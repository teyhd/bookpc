using System;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;

namespace BookPCBattery
{
    [DataContract]
    internal sealed class BatterySnapshot
    {
        [DataMember(Name = "id")]
        internal string Id = Guid.NewGuid().ToString("D");

        [DataMember(Name = "measuredAt")]
        internal long MeasuredAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        [DataMember(Name = "percent")]
        internal int? Percent;

        [DataMember(Name = "ac")]
        internal bool? Ac;

        [DataMember(Name = "charging")]
        internal bool? Charging;

        internal bool NoBattery;

        internal string Status
        {
            get
            {
                if (NoBattery) return "Без батареи";
                if (Charging == true) return "Заряжается";
                if (Ac == true && Charging == false) return "От сети, без зарядки";
                if (Ac == false) return "От батареи";
                return "Статус неизвестен";
            }
        }

        internal static BatterySnapshot Read()
        {
            var sample = new BatterySnapshot();
            if (!GetSystemPowerStatus(out var state))
                return sample;

            sample.NoBattery = state.BatteryFlag != 255 && (state.BatteryFlag & 128) != 0;
            if (!sample.NoBattery && state.Percent <= 100)
                sample.Percent = state.Percent;
            if (state.AcLineStatus <= 1)
                sample.Ac = state.AcLineStatus == 1;
            if (!sample.NoBattery && state.BatteryFlag != 255)
                sample.Charging = (state.BatteryFlag & 8) != 0;
            return sample;
        }

        internal bool SameReading(BatterySnapshot other) => other != null &&
            Percent == other.Percent && Ac == other.Ac && Charging == other.Charging && NoBattery == other.NoBattery;

        [StructLayout(LayoutKind.Sequential)]
        private struct SystemPowerStatus
        {
            internal byte AcLineStatus;
            internal byte BatteryFlag;
            internal byte Percent;
            internal byte SystemStatusFlag;
            internal uint BatteryLifeTime;
            internal uint BatteryFullLifeTime;
        }

        [DllImport("kernel32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetSystemPowerStatus(out SystemPowerStatus status);
    }
}
