/**
 * POSIX shell command parser.
 *
 * Glob matching a shell action's `target` treats it as one opaque string, so a
 * deny rule for `rm -rf /**` is defeated by every alternative spelling of the
 * same operation: `r''m -rf /`, `/bin/rm --recursive --force /`,
 * `cd / && rm -rf .`, `sudo rm -rf /`. Parsing turns all of them into the same
 * node -- command `rm`, flags `r`/`f` -- so a rule matches the operation rather
 * than the text.
 *
 * SCOPE: this parses POSIX `sh`/`bash` syntax only. If the host executes
 * commands through cmd.exe or PowerShell, the grammars differ and this parser
 * MUST NOT be used to authorize anything -- the gap between a checker's parser
 * and an executor's parser is itself the bypass (see HTTP request smuggling).
 *
 * CONFIDENCE: a shell can compute its own command line. Command substitution,
 * backticks and parameter expansion mean the string that finally executes is
 * not the string being inspected, so no static parser can be sound. Rather than
 * guess, the parser records what it could not model and sets `confident: false`.
 *
 * The result is still returned, because it is asymmetrically useful:
 *
 *   deny  -- may match against a low-confidence parse. Matching more is safe.
 *   allow -- must NOT be granted on a low-confidence parse. Matching more is a
 *            widening of the permission the policy author wrote.
 *
 * This is the same asymmetry `denyRuleMatches` already applies to case.
 */

/** Commands that prefix another command rather than being the real operation. */
const WRAPPERS: ReadonlySet<string> = new Set([
  'sudo', 'doas', 'env', 'nohup', 'command', 'builtin', 'exec',
  'time', 'nice', 'ionice', 'stdbuf', 'setsid',
]);

/** Wrapper flags that consume the following word, so it is not the real command. */
const WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u', '--user', '-g', '--group', '-C', '--chdir', '-n', '-p', '--prompt',
]);

const SEPARATORS: ReadonlySet<string> = new Set([';', '&&', '||', '|', '|&', '&']);
const REDIRECTIONS: ReadonlySet<string> = new Set([
  '>', '>>', '<', '<<', '<<<', '>|', '<>', '&>', '&>>',
  // Descriptor duplication. Without these, `2>&1` tokenizes as a `>` plus a
  // `&` separator, so the trailing `1` is reported as a command named `1`.
  '>&', '<&',
]);
/** Heredoc operators, whose following word names the terminator, not a file. */
const HEREDOC_OPERATORS: ReadonlySet<string> = new Set(['<<', '<<-']);

export interface ShellRedirection {
  /** The operator as written, for example `>` or `2>>`. */
  operator: string;
  /** The file descriptor the operator applied to, when one was written. */
  fd?: string;
  /** The redirection target word. */
  target: string;
  /** Whether the redirection reads the target or writes it. */
  effect: 'read' | 'write';
}

export interface ShellCommand {
  /** Command name with directory prefix, quoting, and wrappers removed. */
  command: string;
  /** The command word exactly as it appeared, before normalization. */
  rawCommand: string;
  /** Wrapper commands stripped from the front, outermost first. */
  wrappers: string[];
  /**
   * Short flags expanded out of clusters plus long flag names, all without
   * leading dashes. `-rf` contributes `r` and `f`; `--recursive --force`
   * contributes `recursive` and `force`, so a rule can test either spelling.
   *
   * Cluster expansion is a heuristic: without per-command knowledge, the `f` in
   * `tar -xf archive` cannot be told from a standalone flag. It over-reports,
   * which is the safe direction for deny and the unsafe one for allow.
   */
  flags: string[];
  /** Arguments that are not flags. */
  operands: string[];
  /** `VAR=value` assignments that prefixed the command. */
  assignments: Record<string, string>;
  redirections: ShellRedirection[];
}

export interface ShellParse {
  /** Every command in the line, split on `;`, `&&`, `||`, `|`, `&`, newline. */
  commands: ShellCommand[];
  /** False when a construct was met that defeats static inspection. */
  confident: boolean;
  /** Human-readable reasons `confident` is false. Empty when it is true. */
  reasons: string[];
}

interface Token {
  kind: 'word' | 'operator';
  value: string;
  /** Set on operator tokens that had an explicit fd, as in `2>`. */
  fd?: string;
}

/** Parse a shell command line. Never throws: unparseable input lowers confidence. */
export function parseShellCommand(input: string): ShellParse {
  const { tokens, reasons } = tokenize(input ?? '');
  const commands = buildCommands(tokens);
  return { commands, confident: reasons.length === 0, reasons };
}

/** Every distinct program the line invokes, wrappers included. */
export function invokedCommands(parse: ShellParse): string[] {
  const names = new Set<string>();
  for (const command of parse.commands) {
    if (command.command) names.add(command.command);
    for (const wrapper of command.wrappers) names.add(wrapper);
  }
  return [...names];
}

function tokenize(input: string): { tokens: Token[]; reasons: string[] } {
  const tokens: Token[] = [];
  const reasons: string[] = [];
  let word = '';
  // Tracked separately from `word` so an explicit empty argument survives as an
  // operand instead of vanishing.
  let started = false;

  const note = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  // A heredoc body is data, not commands. Without tracking it, the lines of
  // `cat <<EOF ... EOF` are parsed as a command list.
  let pendingHeredoc = false;
  let heredocDelimiter: string | undefined;

  const flush = (): void => {
    if (started) {
      tokens.push({ kind: 'word', value: word });
      if (pendingHeredoc) {
        heredocDelimiter = word;
        pendingHeredoc = false;
      }
    }
    word = '';
    started = false;
  };
  const pushOperator = (value: string): void => {
    // A bare-digit word immediately before a redirection is its fd, as in `2>`.
    let fd: string | undefined;
    if (REDIRECTIONS.has(value) && started && /^\d+$/.test(word)) {
      fd = word;
      word = '';
      started = false;
    }
    flush();
    tokens.push({ kind: 'operator', value, fd });
    // Set after the push so flush() above cannot capture the preceding word.
    if (HEREDOC_OPERATORS.has(value)) pendingHeredoc = true;
  };

  for (let index = 0; index < input.length;) {
    const character = input[index];

    if (character === ' ' || character === '\t') {
      flush();
      index += 1;
      continue;
    }
    if (character === '\n' || character === '\r') {
      pushOperator(';');
      index += 1;
      if (heredocDelimiter !== undefined) {
        index = skipHeredocBody(input, index, heredocDelimiter);
        heredocDelimiter = undefined;
      }
      continue;
    }

    // A `#` that begins a word starts a comment. Inside a word it is literal,
    // so `sha#1` stays one operand. Without this, `echo hi # rm -rf /` reports
    // `rm` as an invoked command.
    if (character === '#' && !started) {
      const lineEnd = input.indexOf('\n', index);
      index = lineEnd === -1 ? input.length : lineEnd;
      continue;
    }

    if (character === '\\') {
      if (index + 1 >= input.length) {
        note('trailing backslash');
        index += 1;
        continue;
      }
      // A backslash-newline is a line continuation and contributes nothing.
      if (input[index + 1] === '\n') {
        index += 2;
        continue;
      }
      word += input[index + 1];
      started = true;
      index += 2;
      continue;
    }

    // Single quotes are fully literal: no expansion happens inside them, so a
    // dollar sign or backtick in here is not a danger signal.
    if (character === "'") {
      started = true;
      const end = input.indexOf("'", index + 1);
      if (end === -1) {
        note('unterminated single quote');
        word += input.slice(index + 1);
        break;
      }
      word += input.slice(index + 1, end);
      index = end + 1;
      continue;
    }

    if (character === '"') {
      started = true;
      let scan = index + 1;
      let closed = false;
      while (scan < input.length) {
        const inner = input[scan];
        if (inner === '\\' && scan + 1 < input.length) {
          word += input[scan + 1];
          scan += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          scan += 1;
          break;
        }
        // Expansions stay live inside double quotes.
        if (inner === '`') note('command substitution');
        if (inner === '$') note(input[scan + 1] === '(' ? 'command substitution' : 'variable expansion');
        word += inner;
        scan += 1;
      }
      if (!closed) note('unterminated double quote');
      index = scan;
      continue;
    }

    if (character === '`') {
      note('command substitution');
      word += character;
      started = true;
      index += 1;
      continue;
    }

    if (character === '$') {
      const next = input[index + 1] ?? '';
      if (next === '(') note('command substitution');
      else if (next === '{' || /[A-Za-z_@*#?$!0-9-]/.test(next)) note('variable expansion');
      word += character;
      started = true;
      index += 1;
      continue;
    }

    // Process substitution must be tested before the redirection operators.
    if ((character === '<' || character === '>') && input[index + 1] === '(') {
      note('process substitution');
      word += input.slice(index, index + 2);
      started = true;
      index += 2;
      continue;
    }

    if (character === '(' || character === ')') {
      note('subshell');
      pushOperator(';');
      index += 1;
      continue;
    }

    const operator = matchOperator(input, index);
    if (operator) {
      pushOperator(operator);
      index += operator.length;
      continue;
    }

    word += character;
    started = true;
    index += 1;
  }

  flush();
  return { tokens, reasons };
}

/**
 * Consume a heredoc body, returning the index of the terminator's newline.
 * An unterminated heredoc swallows the rest of the input, which is what the
 * shell does too.
 */
function skipHeredocBody(input: string, from: number, delimiter: string): number {
  let index = from;
  while (index < input.length) {
    const found = input.indexOf('\n', index);
    const lineEnd = found === -1 ? input.length : found;
    // `<<-` strips leading tabs from the terminator, so compare trimmed.
    if (input.slice(index, lineEnd).trim() === delimiter) return lineEnd;
    index = lineEnd + 1;
  }
  return input.length;
}

/** Longest-first so `&&` is never read as two `&`. */
const OPERATORS: readonly string[] = [
  '&>>', '<<<', '<<-', '&&', '||', '>>', '<<', '|&', '>|', '<>', '&>', '>&', '<&',
  ';', '|', '&', '>', '<',
];

function matchOperator(input: string, index: number): string | undefined {
  for (const candidate of OPERATORS) {
    if (input.startsWith(candidate, index)) return candidate;
  }
  return undefined;
}

function buildCommands(tokens: Token[]): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let segment: Token[] = [];

  const close = (): void => {
    const command = buildCommand(segment);
    if (command) commands.push(command);
    segment = [];
  };

  for (const token of tokens) {
    if (token.kind === 'operator' && SEPARATORS.has(token.value)) close();
    else segment.push(token);
  }
  close();
  return commands;
}

function buildCommand(tokens: Token[]): ShellCommand | undefined {
  const assignments: Record<string, string> = {};
  const redirections: ShellRedirection[] = [];
  const wrappers: string[] = [];
  const flags: string[] = [];
  const operands: string[] = [];

  // Split redirections out first; they may appear anywhere in the segment.
  const words: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === 'operator' && REDIRECTIONS.has(token.value)) {
      const next = tokens[index + 1];
      if (next?.kind === 'word') {
        redirections.push({
          operator: token.fd ? `${token.fd}${token.value}` : token.value,
          fd: token.fd,
          target: next.value,
          effect: token.value.startsWith('<') ? 'read' : 'write',
        });
        index += 1;
      }
      continue;
    }
    if (token.kind === 'word') words.push(token.value);
  }

  let cursor = 0;
  let rawCommand: string | undefined;

  // Leading assignments, then the command, unwrapping sudo/env/... as we go.
  for (; cursor < words.length; cursor += 1) {
    const current = words[cursor];
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(current);
    if (assignment && rawCommand === undefined) {
      assignments[assignment[1]] = assignment[2];
      continue;
    }

    const name = basename(current);
    if (WRAPPERS.has(name)) {
      wrappers.push(name);
      // Skip the wrapper's own flags so its option value is not read as the
      // command: in `sudo -u root rm -rf /`, `root` is not the operation.
      let scan = cursor + 1;
      while (scan < words.length && words[scan].startsWith('-') && words[scan] !== '--') {
        if (WRAPPER_VALUE_FLAGS.has(words[scan])) scan += 1;
        scan += 1;
      }
      if (words[scan] === '--') scan += 1;
      cursor = scan - 1;
      continue;
    }

    rawCommand = current;
    break;
  }

  if (rawCommand === undefined) {
    // Assignments or redirections with no command are still a real effect:
    // `> /etc/passwd` truncates the file. Keep the node when there is one.
    if (redirections.length === 0 && Object.keys(assignments).length === 0) return undefined;
    return { command: '', rawCommand: '', wrappers, flags, operands, assignments, redirections };
  }

  let endOfFlags = false;
  for (let index = cursor + 1; index < words.length; index += 1) {
    const argument = words[index];
    if (endOfFlags) {
      operands.push(argument);
      continue;
    }
    if (argument === '--') {
      endOfFlags = true;
      continue;
    }
    if (argument.startsWith('--') && argument.length > 2) {
      flags.push(argument.slice(2).split('=')[0]);
      continue;
    }
    if (argument.startsWith('-') && argument.length > 1) {
      // A cluster: `-rf` contributes `r` and `f`.
      for (const letter of argument.slice(1).split('=')[0]) flags.push(letter);
      continue;
    }
    operands.push(argument);
  }

  return { command: basename(rawCommand), rawCommand, wrappers, flags, operands, assignments, redirections };
}

/** `/bin/rm` and `./rm` are both `rm`. Case is preserved: POSIX names are case-sensitive. */
function basename(value: string): string {
  const normalized = value.replace(/\/+$/, '');
  const cut = normalized.lastIndexOf('/');
  return cut === -1 ? normalized : normalized.slice(cut + 1);
}
