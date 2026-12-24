// Whether a shell command only reads, as one standalone piece of JavaScript: Pi and omp load it into
// their extensions as it is, and core (command-rules.ts) and DeepSeek's runtime (policy.ts) evaluate
// the same text, so every agent is held to one check.
//
// It is a whitelist, not a list of what is dangerous. The command must be plain words in a narrow
// alphabet (no $, backquote, backslash, brace, paren, redirection other than to /dev/null or another
// stream, and a glob only where the names it becomes start with a folder), so what the shell runs is
// what is read here, in bash, zsh, sh or PowerShell alike. Each part's command must be a known
// reading tool, and every word of it that starts with - must be one of that tool's options known to
// only read; anything else, an option this does not know included, is refused. Values of options are
// not skipped: a value that starts with - is judged as an option, which can only refuse more.
//
// readOnlyRefusal gives the part that did not pass, so the agent knows what to change, and
// readOnlyCommand only whether all did. shell is what the caller knows of the shell: roots, the
// conversation's own project folders, and nullInput, that commands read /dev/null as their input.
export type ReadOnlyShell = { roots?: readonly string[]; nullInput?: boolean }
export const READ_ONLY_COMMAND_SOURCE = String.raw`
const READ_ONLY_WINDOWS = typeof process !== 'undefined' && process.platform === 'win32'
// What a word may hold unquoted. On Windows no % (cmd expands %NAME%) and no comma: PowerShell
// passes a,--pre=x on as two arguments, the second an option this never saw.
const READ_ONLY_BARE = READ_ONLY_WINDOWS ? /^[A-Za-z0-9_.\/:=@+~-]$/ : /^[A-Za-z0-9_.\/:=@%,+~-]$/
// Inside double quotes the shell still expands $ and backquotes, and reads ! (history) and a \ before
// one of these, a quote or another \; any other \ it passes on as it is ("a\|b").
// PowerShell also takes curly quotes as quotes and dashes as -, so there only printable ASCII.
const READ_ONLY_DOUBLE_QUOTED = READ_ONLY_WINDOWS ? /[^\x20-\x7e]|[$\x60\\!%^]/ : /[\x00-\x1f\x7f$\x60!]|\\(?:\\|$)/
// Not &>: dash and ash read cmd &>/dev/null as cmd & >/dev/null, the command sent to the background.
const READ_ONLY_REDIRECT = /^(?:[12]?>>?\/dev\/null|[12]?>&[12])$/
const READ_ONLY_REDIRECT_OPEN = /^[12]?>>?$/
// On Windows, PowerShell's own commands under these names: their options are its parameters
// (cat -Wait never ends, -ErrorAction Inquire waits on a prompt), not the tools' below.
const READ_ONLY_POWERSHELL_ALIASES = new Set(['cat', 'ls', 'echo', 'sort', 'diff', 'pwd'])

// Whether the names a word with * ? or ^ becomes all start with a folder it names, none with a -.
// shape is the word with what was quoted taken out of it. zsh may read ^ as a glob too, so HEAD^
// becomes at most names starting with HEAD. Never the first folder of an absolute path (/d*/zero),
// nor names starting with a dot (.* takes in .. in some shells).
function readOnlyPattern(shape) {
  if (shape.includes('***')) return false
  // --include=*.ts becomes at most other names for the same option, whose value only filters.
  if (/^--(?:include|exclude|exclude-dir)=[^\/^]*$/.test(shape)) return true
  if (/^[\^-]/.test(shape)) return false
  const glob = shape.search(/[*?]/)
  if (glob >= 0 && !shape.slice(0, glob).includes('/')) return false
  const segments = shape.split('/').filter((segment) => segment && segment !== '.')
  if (segments.some((segment) => segment === '..' || /^\..*[*?^]/.test(segment))) return false
  return !shape.startsWith('/') || !/[*?^]/.test(segments[0])
}

// The command's parts (split at |, ||, &&, ; and newlines), each a list of words as the shell passes
// them on, or as text the part outside the narrow syntax, up to what made it so.
function readOnlyParts(command) {
  if (typeof command !== 'string') return ''
  if (command.length > 8000) return command
  const parts = [[]]
  // Where each part starts, and what it says.
  let start = 0
  const texts = []
  // Which parts read the one before through a pipe, rather than the agent's own input.
  const piped = [false]
  // Whether what ended the last part (a pipe, && or ||) needs another after it.
  let joined = false
  let text = ''
  let shape = ''
  let started = false
  let quoted = false
  let redirect = false
  const end = () => {
    if (started) parts[parts.length - 1].push({ text, shape, quoted, redirect })
    text = ''
    shape = ''
    started = false
    quoted = false
    redirect = false
  }
  const split = (at, pipe) => {
    end()
    texts.push(command.slice(start, at))
    parts.push([])
    piped.push(pipe)
  }
  for (let at = 0; at < command.length; at++) {
    const char = command[at]
    const next = command[at + 1]
    if (char === ' ' || char === '\t') {
      end()
    } else if (char === '\n' || char === ';' || char === '|') {
      if (char === '\n') {
        end()
        // A blank line, or a line ended by a pipe or &&: the part has yet to start.
        if (parts[parts.length - 1].length === 0) {
          start = at + 1
          continue
        }
      }
      const pipe = char === '|' && next !== '|'
      split(at, pipe)
      joined = char === '|'
      if (char === '|' && next === '|') at++
      start = at + 1
    } else if (char === '&') {
      if (next === '&') {
        split(at, false)
        joined = true
        at++
        start = at + 1
      } else if (started && !quoted && text.endsWith('>')) {
        // 2>&1: a redirection, judged as a whole word below.
        text += char
        started = true
        redirect = true
      } else {
        return command.slice(start, at + 1)
      }
    } else if (char === "'") {
      // cmd does not quote with ', and zsh (RC_QUOTES) reads '' inside quotes as one '.
      if (READ_ONLY_WINDOWS) return command.slice(start, at + 1)
      const close = command.indexOf("'", at + 1)
      if (close < 0 || command[close + 1] === "'") return command.slice(start)
      const inner = command.slice(at + 1, close)
      if (/[\x00-\x1f\x7f]/.test(inner)) return command.slice(start, close + 1)
      text += inner
      shape += inner.replace(/[*?^]/g, '_')
      started = true
      quoted = true
      at = close
    } else if (char === '"') {
      const close = command.indexOf('"', at + 1)
      if (close < 0) return command.slice(start)
      const inner = command.slice(at + 1, close)
      if (READ_ONLY_DOUBLE_QUOTED.test(inner)) return command.slice(start, close + 1)
      text += inner
      shape += inner.replace(/[*?^]/g, '_')
      started = true
      quoted = true
      at = close
    } else if (char === '>') {
      text += char
      started = true
      redirect = true
    } else if ((READ_ONLY_BARE.test(char) || (!READ_ONLY_WINDOWS && /[*?^]/.test(char))) && (text || (char !== '=' && char !== '@'))) {
      // A word may not start with = (zsh: =cmd is a path, =(…) runs it), an empty quote before it
      // or not, or @ (PowerShell splats).
      text += char
      shape += char
      started = true
    } else {
      return command.slice(start, at + 1)
    }
  }
  end()
  texts.push(command.slice(start))
  // Nothing after a last ; or newline.
  if (!joined && parts.length > 1 && parts[parts.length - 1].length === 0) parts.pop()
  const out = []
  for (const [at, part] of parts.entries()) {
    const words = []
    for (let index = 0; index < part.length; index++) {
      const word = part[index]
      if (!word.redirect) {
        if (/[*?^]/.test(word.shape)) {
          if (!readOnlyPattern(word.shape)) return texts[at]
          words.expands = true
        }
        words.push(word.text)
        continue
      }
      if (word.quoted) return texts[at]
      if (READ_ONLY_REDIRECT.test(word.text)) continue
      const target = part[index + 1]
      if (!READ_ONLY_REDIRECT_OPEN.test(word.text) || !target || target.redirect || target.quoted || target.text !== '/dev/null') return texts[at]
      index++
    }
    if (words.length === 0) return texts[at].trim() ? texts[at] : command
    words.piped = piped[at]
    words.said = texts[at]
    out.push(words)
  }
  return out
}

// A tool's options: each one alone or clustered from short letters that take no value, the exact
// words given, or words matching a pattern (an option with its value attached).
function readOnlyOptions(short, exact, patterns) {
  const words = new Set(exact)
  return (word) => words.has(word) || patterns.some((pattern) => pattern.test(word)) ||
    (/^-[a-zA-Z]+$/.test(word) && [...word.slice(1)].every((letter) => short.includes(letter)))
}
const READ_ONLY_ANY = () => true

// git's options for the subcommands below, each word whole: no clusters, since git grep -nOsh is
// -n -O sh, and an attached value only where every subcommand takes one (-S and -G apart, which
// git grep reads as flags). None names a prefix of an option that runs or writes (--text would
// abbreviate blame's --textconv).
const READ_ONLY_GIT_WORDS = [
  '--', '-p', '-u', '-s', '-z', '-n', '-l', '-L', '-v', '-q', '-w', '-b', '-i', '-E', '-F', '-h', '-H', '-c', '-r', '-t',
  '-a', '-M', '-C', '-B', '-A', '-U', '-e', '-W', '-m', '-g', '-x', '-o', '-S', '-G', '-sb',
  '--oneline', '--stat', '--shortstat', '--numstat', '--dirstat', '--name-only', '--name-status', '--patch', '--no-patch', '--raw',
  '--summary', '--cached', '--staged', '--graph', '--decorate', '--no-decorate', '--all', '--branches', '--tags', '--remotes',
  '--reverse', '--first-parent', '--no-merges', '--merges', '--abbrev-commit', '--no-abbrev-commit', '--no-color', '--color',
  '--word-diff', '--color-words', '--ignore-all-space', '--ignore-space-change', '--ignore-blank-lines', '--ignore-case',
  '--follow', '--full-history', '--porcelain', '--short', '--long', '--branch', '--no-renames', '--find-renames', '--find-copies',
  '--check', '--exit-code', '--quiet', '--verbose', '--line-number', '--count', '--files-with-matches', '--files-without-match',
  '--heading', '--break', '--show-function', '--function-context', '--full-name', '--untracked', '--no-index', '--ignored',
  '--show-current', '--list', '--show-toplevel', '--show-prefix', '--show-cdup', '--is-inside-work-tree', '--git-dir',
  '--absolute-git-dir', '--abbrev-ref', '--symbolic-full-name', '--verify', '--others', '--modified', '--deleted',
  '--exclude-standard', '--stage', '--recursive', '--full-tree', '--always', '--left-right', '--cherry-pick', '--cherry-mark',
  '--boundary', '--relative', '--minimal', '--histogram', '--patience', '--no-ext-diff', '--no-textconv', '--root', '--parents',
  '--children', '--source', '--date-order', '--topo-order', '--author-date-order', '--numbered', '--email', '--extended-regexp',
  '--fixed-strings', '--basic-regexp', '--word-regexp', '--invert-match', '--null', '--and', '--or', '--not',
  '--all-match', '--is-ancestor', '--independent', '--exact-match', '--no-notes', '--cc',
  '--format', '--pretty', '--author', '--committer', '--grep', '--since', '--until', '--after', '--before', '--date',
  '--max-count', '--skip', '--abbrev', '--diff-filter', '--unified', '--contains', '--merged', '--no-merged', '--points-at', '--sort'
]
const READ_ONLY_GIT_VALUES = /^--(format|pretty|author|committer|grep|since|until|after|before|date|max-count|skip|abbrev|diff-filter|stat|unified|color|color-moved|word-diff|word-diff-regex|decorate|untracked-files|ignore-submodules|find-renames|find-copies|relative|sort|points-at|contains|no-contains|merged|no-merged|max-depth|diff-algorithm|dirstat|branches|tags|remotes|exclude|min-parents|max-parents|diff-merges|candidates|match)=/
const READ_ONLY_GIT_NUMBERS = /^-(\d+|[nUm]\d+|[ABC]\d+|[MCB]\d*%?)$/
const READ_ONLY_GIT_DIFF = readOnlyOptions('', READ_ONLY_GIT_WORDS, [READ_ONLY_GIT_VALUES, READ_ONLY_GIT_NUMBERS, /^-[SGL]./])
const READ_ONLY_GIT_OTHER = readOnlyOptions('', READ_ONLY_GIT_WORDS, [READ_ONLY_GIT_VALUES, READ_ONLY_GIT_NUMBERS])
// blame's -S names a file of revisions it reads (CON, a device, on Windows): no -S, a range by -L only.
const READ_ONLY_GIT_BLAME = readOnlyOptions('', READ_ONLY_GIT_WORDS.filter((word) => word !== '-S'), [READ_ONLY_GIT_VALUES, READ_ONLY_GIT_NUMBERS, /^-L./])
const READ_ONLY_GIT = {
  log: READ_ONLY_GIT_DIFF, show: READ_ONLY_GIT_DIFF, diff: READ_ONLY_GIT_DIFF, blame: READ_ONLY_GIT_BLAME,
  status: READ_ONLY_GIT_OTHER, 'rev-parse': READ_ONLY_GIT_OTHER, 'ls-files': READ_ONLY_GIT_OTHER, 'ls-tree': READ_ONLY_GIT_OTHER,
  grep: READ_ONLY_GIT_OTHER, describe: READ_ONLY_GIT_OTHER, 'merge-base': READ_ONLY_GIT_OTHER, 'cat-file': READ_ONLY_GIT_OTHER,
  stash: READ_ONLY_GIT_DIFF,
  // branch and tag delete, rename, copy and make with -d, -m, -c, -a, -f: only what lists.
  branch: readOnlyOptions('', ['-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--verbose', '--show-current', '--color', '--no-color'],
    [/^--(contains|no-contains|merged|no-merged|points-at|sort|format|color|abbrev)=/]),
  tag: readOnlyOptions('', ['-l', '--list', '-n', '--color', '--no-color'], [/^-n\d+$/, /^--(contains|no-contains|merged|no-merged|points-at|sort|format|color)=/]),
  remote: readOnlyOptions('', ['-v', '--verbose'], [])
}

// One of the conversation's own project folders, itself: a folder under one may be a bare
// repository checked in as files, whose own config runs programs.
function readOnlyRoot(word, shell) {
  const plain = (folder) => {
    const spelled = folder.replace(/\\/g, '/').replace(/(.)\/+$/, '$1')
    return READ_ONLY_WINDOWS ? spelled.toLowerCase() : spelled
  }
  return (shell.roots || []).some((root) => !/[*?^]/.test(root) && plain(root) === plain(word))
}

function readOnlyGit(args, shell) {
  // Only the repository the agent works in or another project's, and nothing else before the
  // subcommand but --no-pager: --git-dir can pick a bare repository too, and -c sets its config.
  let rest = args
  while (rest[0] === '--no-pager' || (rest[0] === '-C' && readOnlyRoot(rest[1] || '', shell))) rest = rest.slice(rest[0] === '-C' ? 2 : 1)
  // %G? and its kin in a format check signatures (as %(signature) does in branch's and tag's): git
  // runs gpg, or the gpgsm or ssh-keygen a forged commit's signature picks.
  if (rest.some((word) => word.includes('%G') || word.includes('%(signature'))) return false
  const [sub = '', ...more] = rest
  const options = READ_ONLY_GIT[sub]
  if (!options || !more.every((word) => !word.startsWith('-') || options(word))) return false
  const operands = more.filter((word) => !word.startsWith('-'))
  const listing = more.includes('-l') || more.includes('--list')
  // git branch x and git tag x make one; with --list they are patterns to list by.
  if (sub === 'branch' || sub === 'tag') return operands.length === 0 || listing
  // git remote show x reaches the remote.
  if (sub === 'remote') return operands.length === 0
  // git stash -x is git stash push -x: the action comes first.
  if (sub === 'stash') return more[0] === 'list' || more[0] === 'show'
  return true
}

// gh reaches whichever host it is pointed at: a repository named host/owner/repo or a URL sends the
// request there, and --web opens a browser. Only owner/repo on gh's own host.
const READ_ONLY_GH_READS = {
  issue: ['view', 'list', 'status'], pr: ['view', 'list', 'status', 'diff', 'checks'], run: ['view', 'list'],
  release: ['view', 'list'], repo: ['view'], label: ['list']
}
// No --search (-S): a list's query goes to GitHub as the search does.
const READ_ONLY_GH_NAMES = 'repo|limit|state|label|author|assignee|json|jq|base|head|branch|sort|order|owner|match|language|created|updated|visibility|topic|stars|user|app|status|event|workflow|commit|mention|milestone|reviewer|color'
const READ_ONLY_GH = readOnlyOptions('', [
  '--', '-R', '-L', '-s', '-l', '-a', '-A', '-c', '-q', '-B', '-H', '-b', '-u',
  '--comments', '--log', '--log-failed', '--name-only', '--patch', '--required', '--include-prs', '--archived', '--exit-status',
  ...READ_ONLY_GH_NAMES.split('|').map((name) => '--' + name)
], [new RegExp('^--(' + READ_ONLY_GH_NAMES + ')=')])
const READ_ONLY_GH_REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

function readOnlyGh(args) {
  // No gh search: its query goes to GitHub, whatever the words read on this machine were.
  const [sub = '', action = ''] = args
  if (!(READ_ONLY_GH_READS[sub] || []).includes(action)) return false
  for (const [index, word] of args.entries()) {
    if (word.includes('://')) return false
    if (word.startsWith('-') && !READ_ONLY_GH(word)) return false
    const repo = word === '-R' || word === '--repo' ? args[index + 1] || '' : (/^--repo=(.+)$/.exec(word) || [])[1]
    if (repo !== undefined && !READ_ONLY_GH_REPO.test(repo)) return false
    // Its jq filter as jq's own: a path, nothing that runs on and on.
    const filter = word === '-q' || word === '--jq' ? args[index + 1] || '' : (/^--jq=(.*)$/.exec(word) || [])[1]
    if (filter !== undefined && !READ_ONLY_JQ_PATH.test(filter)) return false
    if (!word.startsWith('-') && (word.includes(':') || (word.match(/\//g) || []).length > 1)) return false
  }
  return true
}

// uniq writes its second operand: uniq in out. These take the next word as their value. Nothing
// may follow the input: BSD uniq reads options only up to it, so uniq in -f writes to a file named
// -f (a link to ~/.zshenv, say). No -- either: after it a word starting with - is a file.
const READ_ONLY_UNIQ_VALUES = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])
function readOnlyUniq(args) {
  let input = false
  for (const [index, word] of args.entries()) {
    if (input || word === '--') return false
    if (word.startsWith('-') && word !== '-') continue
    if (READ_ONLY_UNIQ_VALUES.has(args[index - 1])) continue
    input = true
  }
  return true
}

// diff -l (--paginate) runs its output through pr, and GNU diff before 3.4 took --p for it.
// Nor -X- (its exclude patterns from the input).
const READ_ONLY_DIFF = (word) => !/^-[^-]*l/.test(word) && !/^--p/.test(word) && !/^-[^-]*X-$/.test(word)

// tail +1f f is tail -f in BSD's old syntax, which never ends: a + word only as -n's or -c's value.
const READ_ONLY_TAIL_WORDS = (args) => args.every((word, index) => !word.startsWith('+') || args[index - 1] === '-n' || args[index - 1] === '-c')

// sed only to print lines by number, sed -n 1,80p f: a script can write (w) or run (e) anything.
const READ_ONLY_SED_WORDS = (args) => args[0] === '-n' && /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(args[1] || '') && args.length > 2 &&
  args.slice(2).every((word) => !word.startsWith('-'))

const READ_ONLY_GREP = readOnlyOptions('EFGiywxvnclLhHsoqrRIabzUT', [
  '--', '-e', '-f', '-A', '-B', '-C', '-m', '-d', '-D', '--include', '--exclude', '--exclude-dir', '--color', '--colour',
  '--ignore-case', '--recursive', '--dereference-recursive', '--line-number', '--count', '--files-with-matches',
  '--files-without-match', '--only-matching', '--invert-match', '--word-regexp', '--line-regexp', '--fixed-strings',
  '--extended-regexp', '--basic-regexp', '--no-filename', '--with-filename', '--quiet', '--silent', '--null',
  '--null-data', '--no-messages', '--byte-offset', '--initial-tab', '--regexp', '--max-count', '--context'
], [/^-([ABCm]?\d+)$/, /^--(include|exclude|exclude-dir|color|colour|context|after-context|before-context|max-count|regexp|file|directories|devices|binary-files|label)=/])

const READ_ONLY_JQ_STEP = '(?:\\.[A-Za-z_][A-Za-z0-9_]*|\\[\\d{0,6}\\]|\\["[^"\\\\]*"\\])'
const READ_ONLY_JQ_PATH = new RegExp('^\\.(?:[A-Za-z_][A-Za-z0-9_]*|\\[\\d{0,6}\\]|\\["[^"\\\\]*"\\])?' + READ_ONLY_JQ_STEP + '*$')

// How many operands a part has: words not starting with -, the values of the options named left out.
function readOnlyOperands(args, valued) {
  return args.filter((word, index) => !word.startsWith('-') && !valued.includes(args[index - 1])).length
}
// grep with nothing to search but its input: no file, no -r.
const READ_ONLY_GREP_VALUED = ['-e', '-f', '-A', '-B', '-C', '-m', '-d', '-D', '--include', '--exclude', '--exclude-dir', '--regexp', '--max-count', '--context']
// Not -r alone either: BSD grep given no path reads its input, where GNU grep reads the folder.
const READ_ONLY_GREP_INPUT = (args) =>
  readOnlyOperands(args, READ_ONLY_GREP_VALUED) >= (args.some((word) => /^(-e|-f|--regexp|--file)/.test(word)) ? 1 : 2)
// grep reads a device it meets as a file (BSD's by default, and -D read for any): only -D skip, and
// a search through folders kept clear of where devices are.
const READ_ONLY_GREP_RECURSIVE = (word, index, args) => (/^-[A-Za-z]*[rR]/.test(word) && !word.startsWith('--')) ||
  ['--recursive', '--dereference-recursive', '--directories=recurse'].includes(word) || (word === '-d' && args[index + 1] === 'recurse')
// -d and --directories take read, skip or recurse as written: BSD grep reads RECURSE as recurse.
const READ_ONLY_GREP_DIRECTORIES = ['read', 'skip', 'recurse']
// Not up out of a folder, whose end no word shows, nor / or a system's folders of devices and pipes.
function readOnlyFolder(word) {
  const segments = word.split(/[\\/]/).filter((segment) => segment && segment !== '.')
  if (segments.includes('..') || word.startsWith('\\')) return false
  if (word.startsWith('~')) return /^~\/./.test(word)
  if (/^[A-Za-z]:/.test(word)) return /^[A-Za-z]:\//.test(word) && segments.length > 1
  return !word.startsWith('/') || (segments.length > 0 && !['dev', 'proc', 'sys', 'run'].includes(segments[0].toLowerCase()))
}
function readOnlyGrep(args) {
  if (args.some((word, index) => (word === '-D' && args[index + 1] !== 'skip') || (word.startsWith('--devices=') && word !== '--devices=skip'))) return false
  if (args.some((word, index) => (word === '-d' && !READ_ONLY_GREP_DIRECTORIES.includes(args[index + 1])) ||
    (word.startsWith('--directories=') && !READ_ONLY_GREP_DIRECTORIES.includes(word.slice(14))))) return false
  if (!args.some(READ_ONLY_GREP_RECURSIVE)) return true
  const operands = args.filter((word, index) => !word.startsWith('-') && !READ_ONLY_GREP_VALUED.includes(args[index - 1]))
  // The pattern is the first of them unless -e or -f gives it.
  const paths = args.some((word) => /^(-e|-f|--regexp|--file)/.test(word)) ? operands : operands.slice(1)
  return paths.every(readOnlyFolder)
}
const readOnlyInput = (count, valued = []) => (args) => readOnlyOperands(args, valued) >= count
// rg given no path searches its input, not the folder, where that is no terminal.
const READ_ONLY_RG_VALUED = ['-e', '-f', '-g', '-t', '-T', '-m', '-A', '-B', '-C', '-d', '-M', '-r', '-j', '--glob', '--iglob', '--type',
  '--type-not', '--max-count', '--max-depth', '--context', '--after-context', '--before-context', '--regexp', '--sort', '--sortr',
  '--color', '--replace', '--max-columns', '--max-filesize']
const READ_ONLY_RG_INPUT = (args) => args.includes('--files') || args.includes('--type-list') ||
  readOnlyOperands(args, READ_ONLY_RG_VALUED) >= (args.some((word) => /^(-e|-f|--regexp)/.test(word)) ? 1 : 2)

// A device or process file however its path is spelled (//dev/stdin, /./dev/zero, ../../dev/stdin,
// --file=/dev/stdin, -f/dev/stdin), but /dev/null. A folder called dev further down is none
// (scripts/dev, /home/me/dev), where no .. may lead out through a link.
// On Windows, a device under any folder and with any extension (CON, NUL.txt, sub\COM1: cat CON
// waits on the console), and a PowerShell drive (env:GH_TOKEN, HKLM:\...) but a disk's (C:).
function readOnlyWindowsDevice(word) {
  if (/^[a-z][a-z0-9]+:/i.test(word.slice(word.indexOf('=') + 1))) return true
  // A drive before it (C:CON) or a space before its extension (CON .txt) names the device too.
  return word.split(/[\\/=]/).some((segment) => /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(segment.replace(/^[a-z]:/i, '').split('.')[0].trim()))
}

// Spelled in any case too: /DEV/zero is /dev/zero on a volume that ignores case (macOS's own).
function readOnlySystemFile(given) {
  const word = given.toLowerCase()
  const segments = word.split('/').flatMap((segment) => segment.split('='))
  if (!segments.includes('dev') && !segments.includes('proc')) return false
  if (word.startsWith('~/') && !segments.includes('..')) return false
  const plain = !word.startsWith('/') && !word.startsWith('-') && !word.startsWith('~') && !word.includes('=') && !segments.includes('..')
  if (plain) return false
  const kept = []
  for (const segment of word.split('/')) {
    if (segment === '..') kept.pop()
    else if (segment && segment !== '.') kept.push(segment)
  }
  if (word.startsWith('/') && !segments.includes('..')) return ['dev', 'proc'].includes(kept[0]) && kept.join('/') !== 'dev/null'
  return !(word.startsWith('/') && kept.join('/') === 'dev/null')
}

// Each reading tool, and the options it may be given (any, for those with none that writes or runs
// anything), with a check of its words where the options are not enough.
const READ_ONLY_TOOLS = {
  // Where a tool reads its input given no file, its options are its own, each whole: an option of
  // another tool, or one cut short (head --line 1, which GNU reads as --lines), may make a file of
  // a value and leave nothing to read but the input.
  // Not --color or --hyperlink, nor any cut short to them (--co, --hy=always: omp's ls takes the
  // shortest unambiguous): omp's own ls then resolves each link's target, and one that names
  // ssh://host connects.
  ls: { options: (word) => !/^--(co|hy)/.test(word) },
  cat: { options: readOnlyOptions('benstuvAET', ['--', '--number', '--number-nonblank', '--squeeze-blank', '--show-all', '--show-ends', '--show-tabs', '--show-nonprinting'], []), input: readOnlyInput(1) },
  head: {
    options: readOnlyOptions('qv', ['--', '-n', '-c', '--lines', '--bytes', '--quiet', '--silent', '--verbose'], [/^-[nc]?-?\d+[bkmKMG]?$/, /^--(lines|bytes)=-?\d+[bkmKMG]?$/]),
    input: readOnlyInput(1, ['-n', '-c', '--lines', '--bytes'])
  },
  wc: { options: readOnlyOptions('clmwL', ['--', '--bytes', '--chars', '--lines', '--words', '--max-line-length'], []), input: readOnlyInput(1) },
  stat: { options: READ_ONLY_ANY }, du: { options: (word) => !/^-[^-]*X-$/.test(word) && !/^--f/.test(word) }, df: { options: READ_ONLY_ANY }, which: { options: (word) => word === '-a' || word === '-s' },
  basename: { options: READ_ONLY_ANY }, dirname: { options: READ_ONLY_ANY }, realpath: { options: READ_ONLY_ANY },
  readlink: { options: READ_ONLY_ANY }, pwd: { options: READ_ONLY_ANY }, uname: { options: READ_ONLY_ANY },
  whoami: { options: READ_ONLY_ANY },
  cut: {
    options: readOnlyOptions('nswz', ['--', '-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters', '--output-delimiter',
      '--complement', '--only-delimited', '--zero-terminated'], [/^-[bcf][0-9,-]+$/, /^-d.+$/, /^--(delimiter|fields|bytes|characters|output-delimiter)=/]),
    input: readOnlyInput(1, ['-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters', '--output-delimiter'])
  },
  tr: { options: READ_ONLY_ANY, input: () => false }, cmp: {
    options: readOnlyOptions('bhlsxz', ['--', '-n', '-i', '--bytes', '--ignore-initial', '--print-bytes', '--quiet', '--silent', '--verbose'], [/^-[ni]\d[\d:kKMG]*$/, /^--(bytes|ignore-initial)=[\d:kKMG]+$/]),
    input: readOnlyInput(2, ['-n', '-i', '--bytes', '--ignore-initial'])
  },
  diff: { options: READ_ONLY_DIFF }, echo: { options: READ_ONLY_ANY }, true: { options: READ_ONLY_ANY },
  // Not -f or -F: they never end.
  tail: { options: readOnlyOptions('qvr', ['--', '-n', '-c', '--quiet', '--silent', '--verbose'], [/^-[nc]?\+?\d+[bkmKMG]?$/, /^--(lines|bytes)=\+?\d+$/]), words: READ_ONLY_TAIL_WORDS, input: readOnlyInput(1, ['-n', '-c', '--lines', '--bytes']) },
  sed: { options: (word) => word === '-n', words: READ_ONLY_SED_WORDS },
  // printf -v sets a variable instead of printing, and its name may run a command: -v 'a[$(id)]'.
  // zsh works out a number it is given (%d, or a width of *) as arithmetic, which runs one the same
  // way: only text.
  printf: { options: READ_ONLY_ANY, words: (args) => args.length > 0 && !args[0].startsWith('-') && /^(?:[^%]|%%|%-?\d*(?:\.\d+)?[sb])*$/.test(args[0]) },
  rg: {
    options: readOnlyOptions('iSsFnNHIlcwxvoUuLapqb0', [
      '--', '-e', '-f', '-g', '-t', '-T', '-m', '-A', '-B', '-C', '-d', '-M', '-r', '-j',
      '--files', '--hidden', '--no-ignore', '--no-ignore-vcs', '--no-heading', '--heading', '--json', '--vimgrep', '--count',
      '--count-matches', '--files-with-matches', '--files-without-match', '--type-list', '--trim', '--fixed-strings',
      '--ignore-case', '--smart-case', '--case-sensitive', '--word-regexp', '--line-regexp', '--invert-match', '--only-matching',
      '--multiline', '--follow', '--line-number', '--no-line-number', '--with-filename', '--no-filename', '--null', '--text',
      '--column', '--byte-offset', '--stats', '--no-messages', '--glob', '--iglob', '--type', '--type-not', '--max-count',
      '--max-depth', '--context', '--after-context', '--before-context', '--regexp', '--sort', '--sortr', '--color', '--replace',
      '--max-columns', '--max-filesize'
    ], [/^-[ABCmMdj]\d+$/, /^--(glob|iglob|type|type-not|max-count|max-depth|context|after-context|before-context|regexp|sort|sortr|color|replace|max-columns|max-filesize|threads|encoding)=/]),
    input: READ_ONLY_RG_INPUT
  },
  grep: { options: READ_ONLY_GREP, input: READ_ONLY_GREP_INPUT, words: readOnlyGrep }, egrep: { options: READ_ONLY_GREP, input: READ_ONLY_GREP_INPUT, words: readOnlyGrep },
  fgrep: { options: READ_ONLY_GREP, input: READ_ONLY_GREP_INPUT, words: readOnlyGrep },
  find: {
    options: readOnlyOptions('', [
      '--', '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-regextype', '-type', '-xtype',
      '-maxdepth', '-mindepth', '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-newer', '-empty', '-perm',
      '-user', '-group', '-uid', '-gid', '-links', '-inum', '-samefile', '-print', '-print0', '-prune', '-not', '-and', '-or',
      '-o', '-a', '-depth', '-follow', '-L', '-H', '-P', '-xdev', '-mount', '-readable', '-writable', '-executable', '-true',
      '-false', '-nouser', '-nogroup', '-ls'
    ], [/^-\d+[ckMGwbsmhd]?$/, /^-newer[aBcmt]{2}$/])
  },
  tree: {
    options: readOnlyOptions('adfilsughpDFCnNxqvrtUcJXA', [
      '--', '-L', '-P', '-I', '--noreport', '--dirsfirst', '--gitignore', '--prune', '--matchdirs', '--ignore-case', '--du', '--si',
      '--charset', '--filelimit', '--sort'
    ], [/^-L\d+$/, /^--(charset|filelimit|sort)=/])
  },
  // Not -z: it runs a program to uncompress, nor -C, which writes a compiled magic file, nor -p,
  // which sets the files' access times back. No tool here reads the names of its files from a file
  // or its input (file -f, du --files0-from): a name put together as the command runs is one no
  // word shows, and omp's own file and du open ssh://host as one.
  file: {
    options: readOnlyOptions('bihLNkrsl0E', [
      '--', '-m', '-F', '-P', '-e', '--mime', '--mime-type', '--mime-encoding', '--brief', '--dereference', '--no-dereference',
      '--keep-going', '--raw', '--no-pad', '--print0', '--separator', '--magic-file', '--exclude', '--parameter'
    ], [/^--(separator|magic-file|exclude|parameter)=/])
  },
  // Not -o, which writes, -T, which writes elsewhere, or --compress-program, which runs one.
  sort: {
    options: readOnlyOptions('bdfgiMhnRrsuVcCz', [
      '--', '-k', '-t', '--key', '--field-separator', '--numeric-sort', '--general-numeric-sort', '--human-numeric-sort',
      '--month-sort', '--version-sort', '--random-sort', '--reverse', '--unique', '--ignore-case', '--ignore-leading-blanks',
      '--dictionary-order', '--stable', '--check', '--zero-terminated'
    ], [/^-k[0-9.,a-zA-Z]+$/, /^-t.$/, /^--(key|field-separator|sort)=/]),
    input: readOnlyInput(1, ['-k', '-t', '--key', '--field-separator'])
  },
  uniq: {
    options: readOnlyOptions('cdiuDz', [
      '-f', '-s', '-w', '--count', '--repeated', '--unique', '--ignore-case', '--zero-terminated', '--all-repeated', '--group',
      '--skip-fields', '--skip-chars', '--check-chars'
    ], [/^-[fsw]\d+$/, /^--(skip-fields|skip-chars|check-chars|all-repeated|group)=/]),
    words: readOnlyUniq,
    input: readOnlyInput(1, ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])
  },
  // jq only to pick a path out (.a.b[0], .[]): its language loops (range, recurse, def), builds
  // strings of any size and runs regular expressions that backtrack, and -f reads it from a file.
  jq: {
    options: readOnlyOptions('rcesnSjaCM', [
      '--raw-output', '--compact-output', '--slurp', '--null-input', '--sort-keys', '--tab', '--exit-status', '--join-output',
      '--ascii-output', '--color-output', '--monochrome-output', '--raw-output0'
    ], []),
    words: (args) => READ_ONLY_JQ_PATH.test(args.find((word) => !word.startsWith('-')) || ''),
    input: (args) => args.includes('-n') || args.includes('--null-input') || readOnlyOperands(args, []) >= 2
  },
  git: { options: READ_ONLY_ANY, words: readOnlyGit },
  gh: { options: READ_ONLY_ANY, words: readOnlyGh },
  // Only to a project's folder: a git run after it, or in the shell an agent keeps open, is in the
  // folder it left.
  cd: { options: () => false, words: (args, shell) => args.length === 1 && readOnlyRoot(args[0], shell) }
}

// These take their words by count or place, which a glob's names would change.
const READ_ONLY_COUNTED = ['uniq', 'gh', 'cd', 'printf']

// The first part of the command that may do more than read, as text (empty for an empty one), or
// null where every part only reads.
//
// On Windows no word is a cmd switch (sort /O writes a file) or a UNC path (//host/share, which
// reaches that host and hands it the user's NTLM hash), and PowerShell's own commands get no options.
//
// Nothing that never ends either: no device or process file (/dev/zero, /proc/self/fd/0) but
// /dev/null, no backreference (\1: grep backtracks on it without end), and a tool that would read
// the agent's own input, which may never close, only from a pipe or where that is /dev/null: given
// no file of its own (cat alone, grep x), or - for one.
function readOnlyRefusal(command, shell = {}) {
  const said = (text) => text.trim().length > 200 ? text.trim().slice(0, 200) + '…' : text.trim()
  const parts = readOnlyParts(command)
  if (typeof parts === 'string') return said(parts)
  const refused = parts.find((part) => {
    const [tool, ...args] = part
    const spec = Object.prototype.hasOwnProperty.call(READ_ONLY_TOOLS, tool) ? READ_ONLY_TOOLS[tool] : null
    if (!spec || (part.expands && READ_ONLY_COUNTED.includes(tool))) return true
    // No address in any word, an option's value included, as quotes leave it: omp's own bash
    // reads ssh://, pr:// and its other schemes in cat, ls, grep and the rest, and connects.
    if (args.some((word) => readOnlySystemFile(word) || /\\[1-9]/.test(word) || /[A-Za-z0-9+.-]:\/\//.test(word))) return true
    // Input given as an option's value is input too: --files-from=-, --from-file=-.
    if (!part.piped && !shell.nullInput && (args.some((word) => word === '-' || word.endsWith('=-')) || (spec.input && !spec.input(args)))) return true
    // A short option's value given with it (git blame -SCON) names a file as well.
    if (READ_ONLY_WINDOWS && args.some((word) => word.startsWith('/') || word.includes('//') || readOnlyWindowsDevice(word) ||
      (/^-[A-Za-z]./.test(word) && readOnlyWindowsDevice(word.slice(2))) ||
      (READ_ONLY_POWERSHELL_ALIASES.has(tool) && word.startsWith('-')))) return true
    if (!args.every((word) => !word.startsWith('-') || word === '-' || spec.options(word))) return true
    return Boolean(spec.words) && !spec.words(args, shell)
  })
  return refused ? said(refused.said) : null
}

function readOnlyCommand(command, shell) {
  return readOnlyRefusal(command, shell) === null
}
`
