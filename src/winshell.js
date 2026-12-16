/**
 * Commands on Windows run through cmd.exe (shell: true), so that `npx` and
 * other .cmd launchers are found. Node then joins the command and its
 * arguments with spaces and quotes nothing, so a path with a space in it
 * (C:\Program Files\nodejs\node.exe, C:\Users\Ana Ruiz\...) splits in two
 * and cmd.exe answers "'C:\Program' is not recognized". Build the command
 * line here instead, quoted, and hand it over as one string.
 *
 * cmd.exe reads a line twice when the command is a .cmd launcher: once for
 * `cmd /c`, once more inside the launcher, where the arguments come back
 * through %*. A value can only cross both readings safely if every metacharacter
 * in it stays between balanced double quotes, so:
 * - a double quote inside a value cannot be passed: cmd.exe has no escape for
 *   it that holds in both readings (an escaped quote still flips its quote
 *   state). No Windows path can hold one, so such a value is refused;
 * - so is a line break, where cmd.exe ends the command;
 * - `%` is expanded by cmd.exe even inside quotes (%PATH%), so it is written
 *   outside them, as ^%, between quoted pieces: "50"^%" off" reads as 50% off.
 * `!` is only special with delayed expansion, which cmd /c leaves off.
 */

const REFUSED = /["\r\n\0]/

/** One argument as cmd.exe and the program's own parser both read it back. */
export function quoteWindowsArg(value) {
  const text = String(value ?? '')
  if (REFUSED.test(text)) {
    throw new Error(`cannot pass ${JSON.stringify(text)} through cmd.exe: it holds a double quote or a line break`)
  }
  if (text === '') return '""'
  if (!/[\s&|<>^(),;=%!]/.test(text)) return text
  // Backslashes just before a closing quote are doubled so they stay literal.
  return text
    .split('%')
    .map((piece) => (piece === '' ? '' : `"${piece.replace(/(\\+)$/, '$1$1')}"`))
    .join('^%')
}

/** A full command line for spawn(line, { shell: true }) on Windows. */
export function windowsCommandLine(command, args = []) {
  return [command, ...args].map(quoteWindowsArg).join(' ')
}
