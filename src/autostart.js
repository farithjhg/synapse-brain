/**
 * `synapse init --dashboard-at-login`: start the memory map (`synapse serve`)
 * when the user logs in, so http://127.0.0.1:4319 answers even before an agent
 * app has started Synapse. Opt-in. One file per system:
 *
 *   macOS    ~/Library/LaunchAgents/io.github.farithjhg.synapse-dashboard.plist (launchd)
 *   Linux    ~/.config/systemd/user/synapse-dashboard.service (systemd user unit)
 *   Windows  Startup folder: synapse-dashboard.vbs (runs it without a window)
 *
 * Agent apps keep starting their own Synapse; when the dashboard port is taken
 * they report this one's address (see sharedDashboardUrl in brain.js).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const AUTOSTART_LABEL = 'io.github.farithjhg.synapse-dashboard'

/** The serve command: the MCP command with `serve` in place of `mcp`. */
export function serveCommand(server) {
  const args = [...server.args]
  if (args.at(-1) === 'mcp') args[args.length - 1] = 'serve'
  else args.push('serve')
  return { command: server.command, args, ...(server.env ? { env: server.env } : {}) }
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** One systemd ExecStart word, quoted. */
const systemdWord = (text) => `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`
/** A cmd.exe word, quoted when it needs to be. */
const cmdWord = (text) => (/[\s"&|<>^]/.test(text) ? `"${String(text).replace(/"/g, '""')}"` : String(text))

/**
 * The file that starts the dashboard at login on this system, its content, and
 * the commands that start it now. Null where the system has no such place.
 */
export function autostartPlan({ server, home, platform = process.platform, env = process.env, logDir, uid = process.getuid?.() }) {
  const serve = serveCommand(server)
  if (platform === 'darwin') {
    const file = join(home, 'Library', 'LaunchAgents', `${AUTOSTART_LABEL}.plist`)
    const log = join(logDir, 'dashboard.log')
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      `  <key>Label</key><string>${AUTOSTART_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      ...[serve.command, ...serve.args].map((part) => `    <string>${xml(part)}</string>`),
      '  </array>',
      ...(serve.env
        ? ['  <key>EnvironmentVariables</key>', '  <dict>', ...Object.entries(serve.env).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`), '  </dict>']
        : []),
      '  <key>RunAtLoad</key><true/>',
      `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
      `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n')
    const domain = `gui/${uid ?? 501}`
    return {
      file,
      content,
      // bootout fails when it isn't loaded yet; that's fine.
      start: [{ bin: 'launchctl', args: ['bootout', domain, file], optional: true }, { bin: 'launchctl', args: ['bootstrap', domain, file] }],
      remove: `launchctl bootout ${domain} "${file}" && rm "${file}"`,
    }
  }
  if (platform === 'win32') {
    const startup = join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
    const file = join(startup, 'synapse-dashboard.vbs')
    const line = ['cmd', '/c', serve.command, ...serve.args].map(cmdWord).join(' ')
    // Window style 0: no console window; False: don't wait for it.
    const content = `' Starts the Synapse memory map (http://127.0.0.1:4319) when you log in. Delete this file to stop it.\r\nCreateObject("WScript.Shell").Run "${line.replace(/"/g, '""')}", 0, False\r\n`
    return { file, content, start: [{ bin: 'wscript', args: [file] }], remove: `del "${file}"` }
  }
  if (platform === 'linux') {
    const file = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user', 'synapse-dashboard.service')
    const content = [
      '[Unit]',
      'Description=Synapse memory map (http://127.0.0.1:4319)',
      '',
      '[Service]',
      `ExecStart=${[serve.command, ...serve.args].map(systemdWord).join(' ')}`,
      ...Object.entries(serve.env ?? {}).map(([key, value]) => `Environment=${systemdWord(`${key}=${value}`)}`),
      'Restart=no',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
    return {
      file,
      content,
      start: [
        { bin: 'systemctl', args: ['--user', 'daemon-reload'] },
        { bin: 'systemctl', args: ['--user', 'enable', '--now', 'synapse-dashboard.service'] },
      ],
      remove: `systemctl --user disable --now synapse-dashboard.service && rm "${file}"`,
    }
  }
  return null
}

/** Write the login item and start it now. */
export function setupAutostart({ server, home, platform, env, logDir, uid, dryRun = false, run }) {
  const plan = autostartPlan({ server, home, platform, env, logDir, uid })
  if (!plan) return { status: 'error', detail: `starting the dashboard at login is not supported on ${platform}` }
  const current = existsSync(plan.file) ? readFileSync(plan.file, 'utf8') : null
  if (current === plan.content) return { status: 'unchanged', detail: plan.file }
  if (dryRun) return { status: current === null ? 'would-add' : 'would-replace', detail: plan.file }
  mkdirSync(dirname(plan.file), { recursive: true })
  if (logDir) mkdirSync(logDir, { recursive: true })
  const temp = `${plan.file}.${process.pid}.tmp`
  writeFileSync(temp, plan.content)
  renameSync(temp, plan.file)
  for (const step of plan.start) {
    try {
      run(step.bin, step.args)
    } catch (error) {
      if (step.optional) continue
      return {
        status: current ? 'replaced' : 'added',
        detail: `${plan.file} (starts at your next login; starting it now failed: ${String(error.message).split('\n')[0]})`,
        remove: plan.remove,
      }
    }
  }
  return { status: current ? 'replaced' : 'added', detail: `${plan.file} (running now)`, remove: plan.remove }
}
