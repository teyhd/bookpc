using System;
using System.Drawing;
using System.IO;
using System.Media;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace BookPCBattery
{
    internal sealed class BatteryOverlay : Form
    {
        private readonly BatteryConnection connection;
        private readonly Timer timer;
        private readonly Timer pulseTimer;
        private readonly Label percent;
        private readonly Label status;
        private readonly Label link;
        private readonly ContextMenuStrip actions;
        private readonly ToolStripMenuItem connectionStatus;
        private readonly ToolStripMenuItem visibilityAction;
        private readonly NotifyIcon tray;
        private readonly string hiddenMarker;
        private readonly string lowMarker;
        private readonly Action playLowSound;
        private bool indicatorHidden;
        private bool inLowEpisode;
        private bool pulseOn;
        private BatterySnapshot lastSample;
        private Point dragStart;

        internal BatteryOverlay(BatteryConnection connection, string folder, Action playLowSound = null)
        {
            this.connection = connection;
            this.playLowSound = playLowSound ?? SystemSounds.Exclamation.Play;
            hiddenMarker = Path.Combine(folder, "overlay-hidden");
            lowMarker = Path.Combine(folder, "low-battery");
            indicatorHidden = File.Exists(hiddenMarker);
            inLowEpisode = File.Exists(lowMarker);
            Text = "BookPC Battery";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Segoe UI", 9);
            BackColor = Color.FromArgb(27, 35, 48);
            ForeColor = Color.FromArgb(226, 234, 243);
            ClientSize = new Size(152, 64);

            percent = new Label
            {
                Text = "—",
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 20, FontStyle.Bold),
                Location = new Point(10, 2)
            };
            status = new Label { AutoSize = true, Location = new Point(13, 43), Text = "Чтение заряда" };
            link = new Label
            {
                Text = "●",
                AutoSize = true,
                Font = new Font("Segoe UI", 9),
                Location = new Point(126, 9)
            };
            Controls.AddRange(new Control[] { percent, status, link });

            connectionStatus = new ToolStripMenuItem { Enabled = false };
            visibilityAction = new ToolStripMenuItem("", null, (_, __) => ToggleIndicator());
            actions = new ContextMenuStrip();
            actions.Items.AddRange(new ToolStripItem[]
            {
                connectionStatus, visibilityAction, new ToolStripSeparator(),
                new ToolStripMenuItem("Закрыть до следующего входа", null, (_, __) => Application.ExitThread())
            });
            tray = new NotifyIcon { Icon = SystemIcons.Information, Text = Text, Visible = true, ContextMenuStrip = actions };
            tray.DoubleClick += (_, __) => ToggleIndicator();
            foreach (Control control in new Control[] { this, percent, status, link })
            {
                control.ContextMenuStrip = actions;
                control.MouseDown += (_, e) =>
                {
                    if (e.Button == MouseButtons.Left)
                        dragStart = new Point(Cursor.Position.X - Left, Cursor.Position.Y - Top);
                };
                control.MouseMove += (_, e) =>
                {
                    if (e.Button == MouseButtons.Left)
                        Location = new Point(Cursor.Position.X - dragStart.X, Cursor.Position.Y - dragStart.Y);
                };
            }

            timer = new Timer { Interval = 150 };
            timer.Tick += async (_, __) =>
            {
                if (timer.Interval != 2000)
                    timer.Interval = 2000;
                await RefreshBatteryAsync();
            };
            pulseTimer = new Timer { Interval = 600 };
            pulseTimer.Tick += (_, __) =>
            {
                pulseOn = !pulseOn;
                UpdatePercentColor();
            };
            FormClosed += (_, __) => Application.ExitThread();
        }

        internal void Start()
        {
            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(workArea.Right - Width - 14, workArea.Top + 58);
            UpdateVisibility();
            RefreshConnectionStatus();
            timer.Start();
        }

        // Keep the indicator above normal windows while leaving keyboard focus in the current app.
        protected override bool ShowWithoutActivation => true;

        protected override CreateParams CreateParams
        {
            get
            {
                var properties = base.CreateParams;
                properties.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                return properties;
            }
        }

        private async Task RefreshBatteryAsync()
        {
            var sample = BatterySnapshot.Read();
            DisplayReading(sample);
            connection.Observe(sample);
            RefreshConnectionStatus();
            await connection.SyncAsync();
            if (!IsDisposed)
                RefreshConnectionStatus();
        }

        private void DisplayReading(BatterySnapshot sample)
        {
            lastSample = sample;
            string percentage = sample.Percent.HasValue ? sample.Percent + "%" : "—";
            percent.Text = percentage;
            status.Text = sample.Status;
            tray.Text = "BookPC Battery · " + percentage + " · " + sample.Status;
            var icon = sample.Percent < 10 ? SystemIcons.Warning : SystemIcons.Information;
            if (tray.Icon != icon)
                tray.Icon = icon;

            if (sample.Percent < 10 && !inLowEpisode)
            {
                inLowEpisode = true;
                StoreMarker(lowMarker, true);
                playLowSound();
            }
            else if (sample.Percent >= 10 && inLowEpisode)
            {
                inLowEpisode = false;
                StoreMarker(lowMarker, false);
            }
            RefreshPulse();
        }

        private void RefreshPulse()
        {
            if (lastSample?.Percent < 10 && !indicatorHidden)
            {
                if (!pulseTimer.Enabled)
                {
                    pulseOn = true;
                    pulseTimer.Start();
                }
            }
            else
            {
                pulseTimer.Stop();
                pulseOn = false;
            }
            UpdatePercentColor();
        }

        private void UpdatePercentColor()
        {
            if (lastSample?.Percent < 10)
                percent.ForeColor = pulseOn ? Color.FromArgb(255, 148, 112) : Color.FromArgb(255, 211, 173);
            else if (lastSample?.Charging == true)
                percent.ForeColor = Color.FromArgb(114, 236, 173);
            else
                percent.ForeColor = lastSample?.Percent <= 15 ? Color.FromArgb(255, 171, 123) : ForeColor;
        }

        private void RefreshConnectionStatus()
        {
            connectionStatus.Text = connection.ComputerId.HasValue
                ? "Ноутбук №" + connection.ComputerId + " · " + connection.Status
                : connection.Status;
            link.ForeColor = !connection.IsPaired ? Color.FromArgb(255, 197, 114)
                : connection.Status == "Подключён к BookPC" ? Color.FromArgb(114, 236, 173)
                : Color.FromArgb(158, 184, 215);
            link.AccessibleName = connectionStatus.Text;
        }

        private void ToggleIndicator()
        {
            indicatorHidden = !indicatorHidden;
            StoreMarker(hiddenMarker, indicatorHidden);
            UpdateVisibility();
            RefreshPulse();
        }

        private void UpdateVisibility()
        {
            visibilityAction.Text = indicatorHidden ? "Показать заряд поверх окон" : "Скрыть заряд поверх окон";
            if (indicatorHidden)
                Hide();
            else
                Show();
        }

        private static void StoreMarker(string path, bool enabled)
        {
            try
            {
                if (enabled)
                    AppFiles.Write(path, new byte[] { 1 });
                else
                    File.Delete(path);
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException) { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && !IsDisposed)
            {
                timer.Dispose();
                pulseTimer.Dispose();
                tray.Visible = false;
                tray.Dispose();
                actions.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
