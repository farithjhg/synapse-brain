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

export const DOCTOR_LABEL = 'io.github.farithjhg.synapse-doctor'

/** The MCP command with another subcommand (and its flags) in place of `mcp`. */
export function withSubcommand(server, sub, ...flags) {
  const args = [...server.args]
  if (args.at(-1) === 'mcp') args.splice(-1, 1, sub, ...flags)
  else args.push(sub, ...flags)
  return { command: server.command, args, ...(server.env ? { env: server.env } : {}) }
}

/** The serve command: the MCP command with `serve` in place of `mcp`. */
export function serveCommand(server) {
  return withSubcommand(server, 'serve')
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** One systemd ExecStart word, quoted. */
const systemdWord = (text) => `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`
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

const unxml = (text) => String(text).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/**
 * The login item `--dashboard-at-login` wrote, and the command it runs, or
 * null when there is none. Windows' file is reported without its command.
 */
export function readAutostart({ home, platform = process.platform, env = process.env, logDir }) {
  const plan = autostartPlan({ server: { command: 'npx', args: ['mcp'] }, home, platform, env, logDir: logDir ?? home })
  if (!plan || !existsSync(plan.file)) return null
  const text = readFileSync(plan.file, 'utf8')
  if (platform === 'darwin') {
    const array = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)
    const words = array ? [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => unxml(match[1])) : []
    const vars = text.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)
    const entryEnv = vars ? Object.fromEntries([...vars[1].matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map((match) => [unxml(match[1]), unxml(match[2])])) : null
    return { file: plan.file, ...(words.length ? { command: words[0], args: words.slice(1) } : {}), ...(entryEnv ? { env: entryEnv } : {}) }
  }
  if (platform === 'linux') {
    const word = /"((?:[^"\\]|\\.)*)"/g
    const unquote = (part) => part.replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$')
    const exec = text.match(/^ExecStart=(.*)$/m)
    const words = exec ? [...exec[1].matchAll(word)].map((match) => unquote(match[1])) : []
    const pairs = [...text.matchAll(/^Environment=(.*)$/gm)].map((line) => unquote(line[1].replace(/^"|"$/g, '')))
    const entryEnv = pairs.length ? Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)])) : null
    return { file: plan.file, ...(words.length ? { command: words[0], args: words.slice(1) } : {}), ...(entryEnv ? { env: entryEnv } : {}) }
  }
  return { file: plan.file }
}

/** A word for /bin/sh, single-quoted. */
const shWord = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`

/** What the timer says when Node itself is gone, so Synapse can't run at all. */
export const NODE_GONE = 'Synapse cannot start: node or npx is missing or broken (a Node update may have moved it). Reinstall Node, then run: npx synapse-brain@latest init'

/**
 * The shell line the health-check timer runs. It checks for the command first,
 * with no Node involved, so a Node update that removed `node` is still
 * reported; then it runs `synapse doctor --notify`, and reports a doctor
 * that could not run at all.
 */
export function doctorScript(server, { platform = process.platform } = {}) {
  const doctor = withSubcommand(server, 'doctor', '--notify', '--quiet')
  const pathPrefix = doctor.env?.PATH ? `PATH=${shWord(doctor.env.PATH)} ` : ''
  const run = `${pathPrefix}${[doctor.command, ...doctor.args].map(shWord).join(' ')}`
  const notify =
    platform === 'darwin'
      ? `osascript -e ${shWord('on run argv')} -e ${shWord('display notification (item 1 of argv) with title "Synapse"')} -e ${shWord('end run')} ${shWord(NODE_GONE)}`
      : `if command -v notify-send >/dev/null 2>&1; then notify-send Synapse ${shWord(NODE_GONE)}; fi; echo ${shWord(NODE_GONE)} >&2`
  // A bare command (npx on the PATH) can only be checked by running it.
  const present = doctor.command.includes('/') ? `[ -x ${shWord(doctor.command)} ]` : `command -v ${shWord(doctor.command)} >/dev/null 2>&1`
  // doctor exits 0 (all well) or 1 (it showed what's wrong itself); anything
  // else means Node never got that far.
  return `if ${present}; then ${run}; code=$?; else code=127; fi; if [ "$code" -gt 1 ]; then ${notify}; fi`
}

/** How often the health check runs: every six hours, and at login. */
export const DOCTOR_EVERY_SECONDS = 6 * 60 * 60

/**
 * The files that run `synapse doctor` on a timer, and how to start and remove
 * them. Null where the system has no such place (Windows, for now).
 */
export function doctorTimerPlan({ server, home, platform = process.platform, env = process.env, logDir, uid = process.getuid?.() }) {
  const script = doctorScript(server, { platform })
  if (platform === 'darwin') {
    const file = join(home, 'Library', 'LaunchAgents', `${DOCTOR_LABEL}.plist`)
    const log = join(logDir, 'doctor.log')
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      `  <key>Label</key><string>${DOCTOR_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>/bin/sh</string>',
      '    <string>-c</string>',
      `    <string>${xml(script)}</string>`,
      '  </array>',
      '  <key>RunAtLoad</key><true/>',
      `  <key>StartInterval</key><integer>${DOCTOR_EVERY_SECONDS}</integer>`,
      `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
      `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n')
    const domain = `gui/${uid ?? 501}`
    return {
      files: [{ file, content }],
      start: [{ bin: 'launchctl', args: ['bootout', domain, file], optional: true }, { bin: 'launchctl', args: ['bootstrap', domain, file] }],
      remove: `launchctl bootout ${domain} "${file}" && rm "${file}"`,
    }
  }
  if (platform === 'linux') {
    const dir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user')
    const service = join(dir, 'synapse-doctor.service')
    const timer = join(dir, 'synapse-doctor.timer')
    return {
      files: [
        {
          file: service,
          content: ['[Unit]', 'Description=Synapse health check (synapse doctor)', '', '[Service]', 'Type=oneshot', `ExecStart=/bin/sh -c ${systemdWord(script)}`, ''].join('\n'),
        },
        {
          file: timer,
          content: ['[Unit]', 'Description=Run the Synapse health check every six hours', '', '[Timer]', 'OnBootSec=10min', `OnUnitActiveSec=${DOCTOR_EVERY_SECONDS / 3600}h`, '', '[Install]', 'WantedBy=timers.target', ''].join('\n'),
        },
      ],
      start: [
        { bin: 'systemctl', args: ['--user', 'daemon-reload'] },
        { bin: 'systemctl', args: ['--user', 'enable', '--now', 'synapse-doctor.timer'] },
      ],
      remove: `systemctl --user disable --now synapse-doctor.timer && rm "${service}" "${timer}"`,
    }
  }
  return null
}

/** Write the health-check timer and start it. */
export function setupDoctorTimer({ server, home, platform, env, logDir, uid, dryRun = false, run }) {
  const plan = doctorTimerPlan({ server, home, platform, env, logDir, uid })
  if (!plan) return { status: 'skipped', detail: `not on ${platform} yet; run \`synapse doctor\` yourself after a Node or system update` }
  const current = plan.files.map(({ file }) => (existsSync(file) ? readFileSync(file, 'utf8') : null))
  const where = plan.files[0].file
  if (plan.files.every(({ content }, index) => current[index] === content)) return { status: 'unchanged', detail: where }
  const existed = current.some((text) => text !== null)
  if (dryRun) return { status: existed ? 'would-replace' : 'would-add', detail: where }
  if (logDir) mkdirSync(logDir, { recursive: true })
  for (const { file, content } of plan.files) {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, content)
    renameSync(temp, file)
  }
  for (const step of plan.start) {
    try {
      run(step.bin, step.args)
    } catch (error) {
      if (step.optional) continue
      return { status: existed ? 'replaced' : 'added', detail: `${where} (starting it now failed: ${String(error.message).split('\n')[0]})`, remove: plan.remove }
    }
  }
  return { status: existed ? 'replaced' : 'added', detail: `${where} (every ${DOCTOR_EVERY_SECONDS / 3600} hours)`, remove: plan.remove }
}
