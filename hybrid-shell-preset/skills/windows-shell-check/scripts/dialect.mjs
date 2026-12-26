// Dialect hints only. Session permissions are checked separately in index.js.
// Match command names, not every possible Verb-Noun combination. For example,
// update-alternatives and test-runner are ordinary executable names.
const CMDLETS = new Set(`
  Get-Service Start-Service Stop-Service Restart-Service Set-Service New-Service Remove-Service
  Get-Process Start-Process Stop-Process Wait-Process Get-WinEvent Get-EventLog
  Get-ChildItem Get-Item Set-Item New-Item Copy-Item Move-Item Remove-Item Rename-Item
  Get-ItemProperty Get-ItemPropertyValue Set-ItemProperty New-ItemProperty Remove-ItemProperty
  Get-Content Set-Content Add-Content Clear-Content Get-FileHash Get-Acl Set-Acl
  Get-Location Set-Location Push-Location Pop-Location Test-Path Resolve-Path Join-Path Split-Path
  Get-Command Get-Help Get-Member Get-Date Get-Host Get-PSDrive Get-ComputerInfo
  Get-Disk Get-Partition Get-Volume Get-PhysicalDisk Get-Clipboard Set-Clipboard
  Write-Host Write-Output Write-Error Write-Warning Read-Host Out-File Out-String Out-Null
  New-Object Add-Type Select-Object Select-String ForEach-Object Where-Object Sort-Object
  Group-Object Measure-Object Compare-Object Tee-Object Format-List Format-Table
  ConvertTo-Json ConvertFrom-Json ConvertTo-Csv ConvertFrom-Csv Import-Csv Export-Csv
  Expand-Archive Compress-Archive Invoke-Command Invoke-Expression Invoke-WebRequest Invoke-RestMethod
  Get-Module Import-Module Install-Module Remove-Module Get-ExecutionPolicy Set-ExecutionPolicy
  Get-Variable Set-Variable Remove-Variable Get-Alias Set-Alias Get-Job Start-Job Stop-Job Receive-Job
  Get-CimInstance Get-CimClass Invoke-CimMethod Get-WmiObject Invoke-WmiMethod
  Get-ScheduledTask Get-ScheduledTaskInfo Register-ScheduledTask Unregister-ScheduledTask
  Get-NetFirewallRule Get-NetFirewallProfile Get-NetAdapter Get-NetIPAddress Get-NetTCPConnection
  Test-Connection Test-NetConnection Get-MpComputerStatus Get-MpPreference Get-LocalUser Get-LocalGroup
  Get-ADUser Get-ADGroup Get-VM Get-Website Get-BitLockerVolume Get-AuthenticodeSignature
`.trim().toLowerCase().split(/\s+/))
const ASSIGNMENT = /^[a-zA-Z_][a-zA-Z0-9_]*=/

/**
 * Yield words grouped by unquoted command separators. Keep the original
 * spelling (including quotes) so a string literal cannot become a command.
 * Leave ambiguous constructs such as here-documents to the chosen shell.
 */
function* commands(source, shell) {
  const bash = shell === 'bash'
  const escape = bash ? '\\' : '`'
  let words = []
  let start = -1
  let quote
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === escape && quote !== "'") {
      if (source[i + 1] !== '\n' && start < 0) start = i
      i++
      continue
    }
    if (quote) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '#' && start < 0) {
      const newline = source.indexOf('\n', i)
      if (newline < 0) break
      i = newline - 1
      continue
    }
    // The body of a here-document, a variable in ((...)), or a multiline
    // PowerShell comment can look just like a command. Do not guess.
    if (bash && (source.startsWith('<<', i) || source.startsWith('((', i))) return
    if (!bash && (source.startsWith('@"', i) || source.startsWith("@'", i) || source.startsWith('<#', i))) return

    const separator = '|;&()\n'.includes(ch)
    if (!separator && !/\s/.test(ch)) {
      if (start < 0) start = i
      if (ch === "'" || ch === '"' || (bash && ch === '`')) quote = ch
      continue
    }
    if (start >= 0) {
      words.push(source.slice(start, i))
      start = -1
    }
    if (separator && words.length) {
      yield words
      words = []
    }
  }
  if (quote) return
  if (start >= 0) words.push(source.slice(start))
  if (words.length) yield words
}

function powerShellHint(words) {
  let i = 0
  while (i < words.length && ASSIGNMENT.test(words[i])) i++
  const head = words[i]
  if (!head) return
  if (/^(?:reg|icacls)(?:\.exe)?$/i.test(head)) return 'a Windows registry or ACL command'
  if (CMDLETS.has(head.toLowerCase())) return 'a PowerShell cmdlet'
  if (/^\[(?:System|Microsoft)\.[a-z]/i.test(head)) return 'a PowerShell type literal'
  if (words.some(word => /^\$env:[a-z_]/i.test(word))) return 'a PowerShell environment variable'
  const path = /^(?:cd|dir|ls)$/i.test(head) ? words[i + 1] : head
  if (/^(?:HKLM|HKCU|HKCR|HKU|HKCC|Cert):/i.test(path)) return 'a PowerShell provider path'
}

function bashHint([head, arg]) {
  if (head === 'export' && ASSIGNMENT.test(arg)) return 'a Bash export assignment'
  if (head === '[[' || (arg === '[[' && /^(?:if|while|until)$/.test(head))) return 'a Bash conditional'
  if (head === 'set' && /^-[eoux]+$/.test(arg)) return 'Bash shell options'
}

export function dialectHint(shell, command) {
  for (const words of commands(command, shell)) {
    const hint = shell === 'bash' ? powerShellHint(words) : bashHint(words)
    if (hint) return hint
  }
}

// These diagnostics never participate in shell routing. Only classify
// positional rg paths. Unknown options may consume a pattern, glob or
// replacement, so leave such commands to the user.
const switches = new Set([
  'files', 'files-with-matches', 'files-without-match', 'fixed-strings', 'ignore-case', 'case-sensitive',
  'smart-case', 'line-number', 'no-line-number', 'hidden', 'no-ignore', 'no-config', 'no-messages',
  'no-heading', 'heading', 'no-filename', 'with-filename', 'no-follow', 'follow', 'word-regexp',
  'line-regexp', 'multiline', 'multiline-dotall', 'json', 'count', 'count-matches', 'quiet', 'pcre2',
  'vimgrep', 'column', 'only-matching', 'no-require-git', 'invert-match', 'text', 'stats',
])
const operands = new Set([
  'glob', 'iglob', 'type', 'type-not', 'type-add', 'type-clear', 'regexp', 'file', 'replace',
  'context', 'after-context', 'before-context', 'max-depth', 'max-count', 'max-columns', 'max-filesize',
  'threads', 'color', 'colors', 'encoding', 'engine', 'sort', 'sortr', 'path-separator',
])

function rgPaths([head, ...args]) {
  if (!/^rg(?:\.exe)?$/i.test(head)) return []
  const paths = []
  let needPattern = true, flags = true
  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    if (flags && word === '--') { flags = false; continue }
    if (flags && word.startsWith('--')) {
      const name = word.slice(2).split('=', 1)[0]
      if (name === 'files' || name === 'regexp' || name === 'file') needPattern = false
      if (operands.has(name)) {
        if (!word.includes('=')) i++
      } else if (!switches.has(name)) return []
    } else if (flags && /^-./.test(word)) {
      for (let j = 1; j < word.length; j++) {
        const flag = word[j]
        if ('defgtTrABCEjmM'.includes(flag)) {
          if (flag === 'e' || flag === 'f') needPattern = false
          if (j + 1 === word.length) i++
          break
        }
        if (!'abcFHiIlLnNopPqsSuvwxzU0.'.includes(flag)) return []
      }
    } else paths.push(word)
  }
  return needPattern ? paths.slice(1) : paths
}

// Static checks omit stderr. For a real tool result also require a known
// matching failure. Never interpolate the query or path in the advice.
export function rgPathHint(command, stderr) {
  if (typeof command !== 'string' || command.length > 65536) return
  const invalid = new Set()
  if (stderr !== undefined) {
    for (const line of stderr.split(/\r?\n/)) {
      if (!line.startsWith('rg: ') || !line.endsWith('(os error 123)')) continue
      const end = line.indexOf(': ', 4)
      if (end > 4) invalid.add(line.slice(4, end))
    }
  }
  for (const words of commands(command, 'pwsh')) {
    for (const word of rgPaths(words)) {
      const quoted = /^(['"])[^'"]*\1$/.test(word)
      const path = quoted ? word.slice(1, -1) : word
      if (/[$\x60"']|^@|^\\\\\?\\/.test(path)) continue
      if (!quoted && /\{[^{}\s,]+,[^{}\s]+\}/.test(path) &&
        (stderr === undefined || (/^ParserError:/i.test(stderr) && stderr.includes(path)))) {
        return 'PowerShell 不会用大括号展开多个路径。请在原权限内分别列出文件路径。'
      }
      if (/[*?]/.test(path) && (stderr === undefined || invalid.has(path))) {
        return "PowerShell 中 rg 的路径通配符加引号也不会展开。用 -g 筛选，如 rg -n -F -g '*.mjs' -- '关键词' scripts。"
      }
    }
  }
}
