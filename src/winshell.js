/**
 * Commands on Windows run through cmd.exe (shell: true), so that `npx` and
 * other .cmd launchers are found. Node then joins the command and its
 * arguments with spaces and quotes nothing, so a path with a space in it
 * (C:\Program Files\nodejs\node.exe, C:\Users\Ana Ruiz\...) splits in two
 * and cmd.exe answers "'C:\Program' is not recognized". Build the command
 * line here instead, quoted, and hand it over as one string.
 */

/** One argument as cmd.exe and the program's own parser both read it back. */
export function quoteWindowsArg(value) {
  const text = String(value ?? '')
  if (text !== '' && !/[\s"&|<>^(),;=%!]/.test(text)) return text
  // Backslashes before a quote, and at the end, are doubled so they stay literal.
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** A full command line for spawn(line, { shell: true }) on Windows. */
export function windowsCommandLine(command, args = []) {
  return [command, ...args].map(quoteWindowsArg).join(' ')
}
