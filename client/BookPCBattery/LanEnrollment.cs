using System;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BookPCBattery
{
    internal static class LanEnrollment
    {
        private const string Host = "pc.platoniks.ru";
        private const string Endpoint = "/api/battery/v1/enroll";

        internal static async Task<HttpResponseMessage> SendAsync(byte[] body)
        {
            string address = Environment.GetEnvironmentVariable("BOOKPC_BATTERY_LAN_SERVER");
            if (!IPAddress.TryParse(address, out IPAddress server) || server.AddressFamily != AddressFamily.InterNetwork)
                throw new InvalidDataException("BOOKPC_BATTERY_LAN_SERVER must contain an IPv4 address.");

            // Public DNS can route through a gateway that obscures the desktop’s LAN address.
            // Keep the certificate name and HTTP Host while connecting directly to ANET.
            using (var client = new TcpClient(AddressFamily.InterNetwork))
            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10)))
            using (timeout.Token.Register(client.Close))
            {
                await client.ConnectAsync(server, 443).ConfigureAwait(false);
                using (var tls = new SslStream(client.GetStream()))
                {
                    await tls.AuthenticateAsClientAsync(Host, null, SslProtocols.None, true).ConfigureAwait(false);
                    string header = "POST " + Endpoint + " HTTP/1.0\r\nHost: " + Host +
                        "\r\nConnection: close\r\nContent-Type: application/json\r\nAccept-Encoding: identity\r\nContent-Length: " +
                        body.Length.ToString(CultureInfo.InvariantCulture) + "\r\n\r\n";
                    byte[] request = Encoding.ASCII.GetBytes(header);
                    await tls.WriteAsync(request, 0, request.Length, timeout.Token).ConfigureAwait(false);
                    await tls.WriteAsync(body, 0, body.Length, timeout.Token).ConfigureAwait(false);

                    byte[] buffer = new byte[4096];
                    using (var response = new MemoryStream())
                    {
                        int count;
                        while ((count = await tls.ReadAsync(buffer, 0, buffer.Length, timeout.Token).ConfigureAwait(false)) != 0)
                        {
                            if (response.Length + count > 16384)
                                throw new InvalidDataException("Enrollment response is too large.");
                            response.Write(buffer, 0, count);
                        }
                        return ReadResponse(response.ToArray());
                    }
                }
            }
        }

        private static HttpResponseMessage ReadResponse(byte[] response)
        {
            string ascii = Encoding.ASCII.GetString(response);
            int separator = ascii.IndexOf("\r\n\r\n", StringComparison.Ordinal);
            int lineEnd = ascii.IndexOf("\r\n", StringComparison.Ordinal);
            if (separator < 0 || lineEnd < 0)
                throw new InvalidDataException("Incomplete enrollment response.");

            var status = ascii.Substring(0, lineEnd).Split(' ');
            if (status.Length < 2 || !status[0].StartsWith("HTTP/1.", StringComparison.Ordinal) ||
                !int.TryParse(status[1], NumberStyles.None, CultureInfo.InvariantCulture, out int code) || code < 100 || code > 599)
                throw new InvalidDataException("Invalid enrollment response status.");

            int offset = separator + 4;
            return new HttpResponseMessage((HttpStatusCode)code)
            {
                Content = new ByteArrayContent(response, offset, response.Length - offset)
            };
        }
    }
}
