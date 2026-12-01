using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Threading.Tasks;

namespace BookPCBattery
{
    internal sealed class BatteryConnection : IDisposable
    {
        private const int QueueLimit = 12000;
        private const int BatchLimit = 50;
        private static readonly TimeSpan SampleAge = TimeSpan.FromDays(7) - TimeSpan.FromMinutes(1);
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private readonly HttpClient client;
        private readonly Func<byte[], Task<HttpResponseMessage>> enroll;
        private readonly string pairingPath;
        private readonly string queuePath;
        private Pairing pairing;
        private List<BatterySnapshot> pending;
        private BatterySnapshot lastSnapshot;
        private TimeSpan lastCapture;
        private TimeSpan retryAt;
        private int failures;
        private int batchSize = BatchLimit;
        private bool sending;

        internal BatteryConnection(string folder, HttpMessageHandler handler = null, Func<byte[], Task<HttpResponseMessage>> enroll = null)
        {
            client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
            {
                BaseAddress = new Uri("https://pc.platoniks.ru/api/battery/v1/"),
                Timeout = TimeSpan.FromSeconds(8)
            };
            this.enroll = enroll ?? LanEnrollment.SendAsync;
            pairingPath = Path.Combine(folder, "pairing.bin");
            queuePath = Path.Combine(folder, "pending.json");
            pairing = LoadPairing();
            var queue = ReadQueue();
            pending = queue != null && pairing?.ComputerId == queue.ComputerId ? queue.Samples : new List<BatterySnapshot>();
            Status = IsPaired ? "Ожидание связи с BookPC" : "Подключение к BookPC…";
        }

        internal bool IsPaired => !string.IsNullOrEmpty(pairing?.Token);
        internal int? ComputerId => pairing?.ComputerId;
        internal string Status { get; private set; }

        private async Task EnrollAsync()
        {
            try
            {
                var request = new EnrollmentRequest { Hostname = Environment.MachineName, ComputerId = Program.ReadSchoolNumber() };
                using (var response = await enroll(Encode(request)))
                {
                    if (response.StatusCode != HttpStatusCode.OK)
                    {
                        RetryLater(response.StatusCode == HttpStatusCode.Conflict || response.StatusCode == HttpStatusCode.Forbidden
                            ? "Подключение ожидает регистрации компьютера"
                            : "Ожидание связи со школьным BookPC");
                        return;
                    }

                    var linked = Read<Pairing>(await response.Content.ReadAsByteArrayAsync());
                    if (linked == null || linked.ComputerId <= 0 || string.IsNullOrWhiteSpace(linked.Token))
                    {
                        RetryLater("Ожидание ответа BookPC");
                        return;
                    }
                    StorePairing(linked);
                    if (pairing?.ComputerId != linked.ComputerId)
                        pending.Clear();
                    pairing = linked;
                    retryAt = TimeSpan.Zero;
                    failures = 0;
                    batchSize = BatchLimit;
                    lastSnapshot = null;
                    Status = "Подключён к BookPC";
                }
            }
            catch (Exception error) when (error is HttpRequestException || error is OperationCanceledException || error is InvalidDataException ||
                error is IOException || error is UnauthorizedAccessException || error is CryptographicException || error is SerializationException ||
                error is SocketException || error is AuthenticationException || error is ObjectDisposedException)
            {
                RetryLater("Ожидание связи со школьным BookPC");
            }
        }

        internal void Observe(BatterySnapshot sample)
        {
            if (ComputerId == null || (sample.SameReading(lastSnapshot) && clock.Elapsed - lastCapture < TimeSpan.FromSeconds(25)))
                return;

            lastSnapshot = sample;
            lastCapture = clock.Elapsed;
            long oldest = DateTimeOffset.UtcNow.Subtract(SampleAge).ToUnixTimeMilliseconds();
            pending.RemoveAll(entry => entry.MeasuredAt < oldest);
            if (pending.Count >= QueueLimit)
                pending.RemoveRange(0, pending.Count - QueueLimit + 1);
            pending.Add(sample);
            SaveQueue();
        }

        internal async Task SyncAsync()
        {
            if (sending || clock.Elapsed < retryAt || (IsPaired && pending.Count == 0))
                return;

            sending = true;
            try
            {
                if (!IsPaired)
                {
                    await EnrollAsync();
                    return;
                }

                // Send a recent reading first alongside older queued readings after a long outage.
                var batch = pending.Take(batchSize).ToArray();
                if (batchSize == BatchLimit && pending.Count > batch.Length)
                    batch[batch.Length - 1] = pending[pending.Count - 1];

                using (var message = new HttpRequestMessage(HttpMethod.Post, "samples"))
                {
                    message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", pairing.Token);
                    message.Content = Content(new SampleRequest { Samples = batch });
                    using (var response = await client.SendAsync(message))
                    {
                        if (response.StatusCode == HttpStatusCode.OK)
                        {
                            Remove(batch);
                            Status = "Подключён к BookPC";
                            failures = 0;
                            batchSize = BatchLimit;
                            retryAt = TimeSpan.Zero;
                        }
                        else if (response.StatusCode == HttpStatusCode.Unauthorized || response.StatusCode == HttpStatusCode.Forbidden)
                        {
                            pairing.Token = null;
                            Status = "Восстановление связи с BookPC…";
                            TrySavePairing();
                        }
                        else if (response.StatusCode == HttpStatusCode.BadRequest || (int)response.StatusCode == 422)
                        {
                            if (batch.Length == 1)
                            {
                                Remove(batch);
                                batchSize = BatchLimit;
                            }
                            else
                                batchSize = batch.Length / 2;
                            Status = "Проверьте дату и время Windows";
                        }
                        else
                            RetryLater();
                    }
                }
            }
            catch (Exception error) when (error is HttpRequestException || error is TaskCanceledException)
            {
                RetryLater();
            }
            finally
            {
                sending = false;
            }
        }

        private void RetryLater(string status = "Нет связи с BookPC. Замеры сохраняются")
        {
            failures = Math.Min(failures + 1, 5);
            retryAt = clock.Elapsed.Add(TimeSpan.FromSeconds(2 << failures));
            Status = status;
        }

        private void Remove(BatterySnapshot[] batch)
        {
            var received = new HashSet<string>(batch.Select(snapshot => snapshot.Id));
            pending.RemoveAll(snapshot => received.Contains(snapshot.Id));
            SaveQueue();
        }

        private static ByteArrayContent Content<T>(T value)
        {
            var content = new ByteArrayContent(Encode(value));
            content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            return content;
        }

        private static byte[] Encode<T>(T value)
        {
            using (var stream = new MemoryStream())
            {
                Serializer<T>().WriteObject(stream, value);
                return stream.ToArray();
            }
        }

        private static T Read<T>(byte[] bytes)
        {
            using (var stream = new MemoryStream(bytes))
                return (T)Serializer<T>().ReadObject(stream);
        }

        private static DataContractJsonSerializer Serializer<T>() => new DataContractJsonSerializer(typeof(T),
            new DataContractJsonSerializerSettings { MaxItemsInObjectGraph = 150000 });

        private Pairing LoadPairing()
        {
            try
            {
                return File.Exists(pairingPath)
                    ? Read<Pairing>(ProtectedData.Unprotect(File.ReadAllBytes(pairingPath), null, DataProtectionScope.CurrentUser))
                    : null;
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException ||
                error is CryptographicException || error is SerializationException)
            {
                return null;
            }
        }

        private void StorePairing(Pairing value) => AppFiles.Write(pairingPath,
            ProtectedData.Protect(Encode(value), null, DataProtectionScope.CurrentUser));

        private void TrySavePairing()
        {
            try { StorePairing(pairing); }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException || error is CryptographicException) { }
        }

        private PendingQueue ReadQueue()
        {
            try
            {
                if (!File.Exists(queuePath))
                    return null;
                var queue = Read<PendingQueue>(File.ReadAllBytes(queuePath));
                if (queue?.Samples == null)
                    return null;
                long oldest = DateTimeOffset.UtcNow.Subtract(SampleAge).ToUnixTimeMilliseconds();
                queue.Samples.RemoveAll(sample => sample == null || sample.MeasuredAt < oldest || !Guid.TryParse(sample.Id, out _));
                return queue;
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException || error is SerializationException)
            {
                return null;
            }
        }

        private void SaveQueue()
        {
            try
            {
                AppFiles.Write(queuePath, Encode(new PendingQueue { ComputerId = pairing.ComputerId, Samples = pending }));
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
            {
                Status = "Не удалось сохранить замеры на диске";
            }
        }

        public void Dispose() => client.Dispose();

        [DataContract]
        private sealed class EnrollmentRequest
        {
            [DataMember(Name = "hostname")]
            internal string Hostname;
            [DataMember(Name = "computerId")]
            internal int? ComputerId;
        }

        [DataContract]
        private sealed class Pairing
        {
            [DataMember(Name = "computerId")]
            internal int ComputerId { get; set; }
            [DataMember(Name = "token")]
            internal string Token;
        }

        [DataContract]
        private sealed class SampleRequest
        {
            [DataMember(Name = "samples")]
            internal BatterySnapshot[] Samples;
        }

        [DataContract]
        private sealed class PendingQueue
        {
            [DataMember]
            internal int ComputerId;
            [DataMember]
            internal List<BatterySnapshot> Samples;
        }
    }
}
