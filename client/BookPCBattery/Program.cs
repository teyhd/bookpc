using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("BookPC — заряд ноутбука")]
[assembly: AssemblyProduct("BookPC Battery")]
[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyFileVersion("1.1.0.0")]

namespace BookPCBattery
{
    internal static class Program
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AppName = "BookPCBattery";

        [STAThread]
        private static void Main()
        {
            string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName);
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
                string version = typeof(Program).Assembly.GetName().Version.ToString(3);
                string installed = Path.Combine(folder, AppName + "-" + version + ".exe");
                string current = Application.ExecutablePath;
                string userId;
                using (var identity = WindowsIdentity.GetCurrent())
                    userId = identity.User.Value;

                if (!string.Equals(current, installed, StringComparison.OrdinalIgnoreCase))
                {
                    using (var installer = new Mutex(false, @"Local\BookPCBatterySetup-" + userId))
                    {
                        try { installer.WaitOne(); }
                        catch (AbandonedMutexException) { }
                        try { Install(current, installed); }
                        finally { installer.ReleaseMutex(); }
                    }
                    return;
                }

                using (var instance = new Mutex(true, @"Local\BookPCBattery-" + userId, out bool first))
                {
                    if (!first)
                        return;
                    using (var connection = new BatteryConnection(folder))
                    using (var overlay = new BatteryOverlay(connection, folder))
                    {
                        overlay.Start();
                        Application.Run();
                    }
                }
            }
            catch (Exception error)
            {
                try
                {
                    Directory.CreateDirectory(folder);
                    AppFiles.Write(Path.Combine(folder, "last-error.txt"), Encoding.UTF8.GetBytes(DateTimeOffset.Now.ToString("O") + " " + error));
                }
                catch (Exception logError) when (logError is IOException || logError is UnauthorizedAccessException) { }
            }
        }

        private static void Install(string source, string target)
        {
            string folder = Path.GetDirectoryName(target);
            Directory.CreateDirectory(folder);
            if (!File.Exists(target) || !Matches(source, target))
                AppFiles.Write(target, File.ReadAllBytes(source));

            using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
                key.SetValue(AppName, "\"" + target + "\"");

            CloseOlderInstances(folder, target);
            using (Process.Start(new ProcessStartInfo(target) { UseShellExecute = false, WorkingDirectory = folder }))
            {
            }
        }

        private static void CloseOlderInstances(string folder, string target)
        {
            int session;
            using (var current = Process.GetCurrentProcess())
                session = current.SessionId;

            foreach (var process in Process.GetProcesses())
            {
                using (process)
                {
                    try
                    {
                        if ((!process.ProcessName.Equals(AppName, StringComparison.OrdinalIgnoreCase) &&
                            !process.ProcessName.StartsWith(AppName + "-", StringComparison.OrdinalIgnoreCase)) || process.SessionId != session)
                            continue;

                        string path = process.MainModule.FileName;
                        if (!string.Equals(Path.GetDirectoryName(path), folder, StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(path, target, StringComparison.OrdinalIgnoreCase))
                            continue;

                        if (process.CloseMainWindow())
                            process.WaitForExit(3000);
                    }
                    catch (Exception error) when (error is Win32Exception || error is InvalidOperationException) { }
                }
            }
        }

        private static bool Matches(string source, string target)
        {
            using (var sha = SHA256.Create())
            using (var first = File.OpenRead(source))
            using (var second = File.OpenRead(target))
                return Convert.ToBase64String(sha.ComputeHash(first)) == Convert.ToBase64String(sha.ComputeHash(second));
        }

        internal static int? ReadSchoolNumber()
        {
            string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"secur\0");
            return ReadSchoolNumber(folder);
        }

        internal static int? ReadSchoolNumber(string folder)
        {
            string primary = Path.Combine(folder, "0.ini");
            return ReadSchoolNumberFile(primary) ?? ReadPlainNumber(primary) ?? ReadSchoolNumberFile(Path.Combine(folder, "settings.ini"));
        }

        private static int? ReadSchoolNumberFile(string path)
        {
            if (!File.Exists(path))
                return null;
            var number = new StringBuilder(32);
            GetPrivateProfileString("Check", "numb", "", number, number.Capacity, path);
            return int.TryParse(number.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int id) && id > 0 ? id : (int?)null;
        }

        private static int? ReadPlainNumber(string path)
        {
            try
            {
                var file = new FileInfo(path);
                if (!file.Exists || file.Length > 64)
                    return null;
                string value = File.ReadAllText(path).Trim();
                return Regex.IsMatch(value, "\\A[0-9]+\\z") && int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out int id) && id > 0
                    ? id : (int?)null;
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
            {
                return null;
            }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetPrivateProfileString(string section, string key, string fallback, StringBuilder value, int capacity, string path);
    }

    internal static class AppFiles
    {
        internal static void Write(string path, byte[] content)
        {
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllBytes(temp, content);
                if (File.Exists(path))
                    File.Replace(temp, path, null, true);
                else
                    File.Move(temp, path);
            }
            finally
            {
                File.Delete(temp);
            }
        }
    }
}
