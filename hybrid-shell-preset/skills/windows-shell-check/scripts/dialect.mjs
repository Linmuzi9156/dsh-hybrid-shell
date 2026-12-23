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
