// One-click setup checks for Windows: Tailscale, autostart, staying awake and
// a firewall rule that only lets Tailscale devices in.
const { app } = require('electron');
const { execFile } = require('child_process');
const tailscale = require('./tailscale');
const admin = require('./host/admin');

const isWin = process.platform === 'win32';
const RULE = 'viewerteam (Tailscale only)';
const TASK = 'viewerteam (admin)';

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

// Runs a PowerShell script with admin rights (one UAC prompt) and waits for it.
function runElevated(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const outer = `$p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden ` +
    `-ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode`;
  return run('powershell', ['-NoProfile', '-Command', outer], 120000);
}

async function acValue(sub, setting) {
  const r = await run('powercfg', ['/query', 'SCHEME_CURRENT', sub, setting]);
  const m = r.stdout.match(/Current AC Power Setting Index:\s*0x([0-9a-f]+)/i);
  return m ? parseInt(m[1], 16) : null;
}

// A logon task that starts the app with administrator rights, without a prompt.
async function hasTask() {
  return (await run('schtasks', ['/query', '/tn', TASK])).ok;
}

// Start the admin copy once this one has quit.
function restartAsAdmin() {
  const { spawn } = require('child_process');
  spawn('cmd.exe', ['/d', '/c', `ping -n 3 127.0.0.1 >nul & schtasks /run /tn "${TASK}"`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  setTimeout(() => app.exit(0), 300);
}

async function check() {
  const task = isWin && await hasTask();
  const ts = await tailscale.status();
  const out = {
    tailscale: { done: ts.installed && ts.running, installed: ts.installed, state: ts.backendState || null },
    autostart: { done: isWin ? task || app.getLoginItemSettings().openAtLogin : false, supported: isWin },
    admin: { done: task && admin.isElevated(), task, elevated: admin.isElevated(), supported: isWin },
    awake: { done: false, supported: isWin },
    firewall: { done: false, supported: isWin },
  };
  if (isWin) {
    const [sleep, hibernate, lid] = await Promise.all([
      acValue('SUB_SLEEP', 'STANDBYIDLE'),
      acValue('SUB_SLEEP', 'HIBERNATEIDLE'),
      acValue('SUB_BUTTONS', 'LIDACTION'),
    ]);
    out.awake.done = sleep === 0 && hibernate === 0 && (lid === null || lid === 0);
    const fw = await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${RULE}`]);
    out.firewall.done = fw.ok && /Enabled:\s*Yes/i.test(fw.stdout);
  }
  return out;
}

async function apply(step, opts = {}) {
  if (!isWin && step !== 'tailscale') return { ok: false, error: 'Windows only' };
  switch (step) {
    case 'autostart':
      if (opts.enabled === false && await hasTask()) return apply('admin', { enabled: false });
      app.setLoginItemSettings({ openAtLogin: opts.enabled !== false && !(await hasTask()), args: ['--hidden'] });
      return { ok: true };

    case 'admin': {
      if (opts.enabled === false) {
        const r = await runElevated(`Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`);
        if (!(await hasTask())) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
        return r;
      }
      if (!(await hasTask())) {
        const exe = process.execPath.replace(/'/g, "''");
        const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`.replace(/'/g, "''");
        const r = await runElevated([
          `$a = New-ScheduledTaskAction -Execute '${exe}' -Argument '--hidden'`,
          `$t = New-ScheduledTaskTrigger -AtLogOn -User '${user}'`,
          `$p = New-ScheduledTaskPrincipal -UserId '${user}' -LogonType Interactive -RunLevel Highest`,
          '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew -StartWhenAvailable',
          `Register-ScheduledTask -TaskName '${TASK}' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`,
        ].join('; '));
        if (!(await hasTask())) return { ok: false, error: r.stderr || 'cancelled' };
      }
      app.setLoginItemSettings({ openAtLogin: false }); // the task starts it now
      if (!admin.isElevated()) restartAsAdmin();
      return { ok: true };
    }

    case 'awake':
      // Never sleep or hibernate on AC power, and keep running with the lid
      // closed while plugged in. Battery behaviour stays as it was.
      return runElevated([
        'powercfg /change standby-timeout-ac 0',
        'powercfg /change hibernate-timeout-ac 0',
        'powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0',
        'powercfg /setactive SCHEME_CURRENT',
      ].join('; '));

    case 'firewall': {
      const exe = process.execPath.replace(/'/g, "''");
      return runElevated([
        `Remove-NetFirewallRule -DisplayName '${RULE}','LocalDesk (Tailscale only)' -ErrorAction SilentlyContinue`,
        // Inbound is blocked by default; this only opens the app to Tailscale IPs.
        `New-NetFirewallRule -DisplayName '${RULE}' -Direction Inbound -Action Allow -Program '${exe}' -RemoteAddress 100.64.0.0/10 -Profile Any | Out-Null`,
      ].join('; '));
    }

    case 'tailscale-login':
      // Opens the browser sign-in if Tailscale is installed but logged out.
      run(tailscale.binary(), ['up'], 300000);
      return { ok: true };

    default:
      return { ok: false, error: `unknown step ${step}` };
  }
}

module.exports = { check, apply, isWin, hasTask };
