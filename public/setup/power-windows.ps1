# WoLDock power-control setup for Windows.
#
# In an elevated PowerShell:
#   $env:WOLDOCK_PUBLIC_KEY='ssh-ed25519 AAAA...'; irm http://<woldock>:4321/setup/power-windows.ps1 | iex
#
# Enables OpenSSH Server, creates a dedicated "woldock" local administrator,
# installs the key and limits SSH logins to that user. Safe to re-run.

[CmdletBinding()]
param(
  [string]$PublicKey = $env:WOLDOCK_PUBLIC_KEY
)

$ErrorActionPreference = 'Stop'
$userName = 'woldock'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) { throw 'Run this in an elevated PowerShell window.' }

$PublicKey = ($PublicKey | Out-String).Trim()
if (-not $PublicKey -or $PublicKey -notmatch '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+)\s+\S+') {
  throw "Missing public key. Run: `$env:WOLDOCK_PUBLIC_KEY='ssh-ed25519 ...'; irm <url> | iex"
}
if ($PublicKey -match '[\r\n]') { throw 'The public key must be a single line.' }

# ---- OpenSSH Server ------------------------------------------------------
$capabilityName = 'OpenSSH.Server~~~~0.0.1.0'
$capability = Get-WindowsCapability -Online -Name $capabilityName -ErrorAction SilentlyContinue
if (-not $capability -or $capability.State -ne 'Installed') {
  Write-Host 'Installing OpenSSH Server...'
  Add-WindowsCapability -Online -Name $capabilityName | Out-Null
}
Set-Service -Name sshd -StartupType Automatic
Start-Service sshd

# ---- dedicated account ---------------------------------------------------
$user = Get-LocalUser -Name $userName -ErrorAction SilentlyContinue
if (-not $user) {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $password = [Convert]::ToBase64String($bytes)
  $secure = ConvertTo-SecureString $password -AsPlainText -Force

  New-LocalUser -Name $userName -Password $secure -PasswordNeverExpires `
    -UserMayNotChangePassword -AccountNeverExpires `
    -Description 'WoLDock SSH power control' | Out-Null
  Write-Host "Created local administrator '$userName' (random password, key login only)."
} else {
  Write-Host "Using existing user '$userName'."
  if ($user.Enabled -eq $false) { Enable-LocalUser -Name $userName }
}

$adminGroup = Get-LocalGroup -SID 'S-1-5-32-544'
$members = @(Get-LocalGroupMember -Group $adminGroup -ErrorAction SilentlyContinue)
$inAdmins = $members | Where-Object { $_.Name -match "\\$([regex]::Escape($userName))$" }
if (-not $inAdmins) {
  Add-LocalGroupMember -Group $adminGroup -Member $userName
  Write-Host "Added '$userName' to Administrators."
}

# ---- authorized key ------------------------------------------------------
$sshDir = Join-Path $env:ProgramData 'ssh'
New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
$authorizedKeys = Join-Path $sshDir 'administrators_authorized_keys'

$current = ''
if (Test-Path $authorizedKeys) {
  $current = [System.IO.File]::ReadAllText($authorizedKeys)
}

if ($current -notmatch [regex]::Escape($PublicKey)) {
  $content = ($current.TrimEnd() + "`r`n" + $PublicKey + "`r`n").TrimStart()
  [System.IO.File]::WriteAllText($authorizedKeys, $content, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host 'Installed the WoLDock public key.'
} else {
  Write-Host 'Public key already installed.'
}

& icacls.exe $authorizedKeys /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null

# ---- restrict SSH to this account ---------------------------------------
$sshdConfig = Join-Path $sshDir 'sshd_config'
$config = ''
if (Test-Path $sshdConfig) { $config = [System.IO.File]::ReadAllText($sshdConfig) }

if ($config -match '(?m)^\s*AllowUsers\b') {
  if ($config -notmatch "(?m)^\s*AllowUsers\b.*\b$([regex]::Escape($userName))\b") {
    Write-Warning "sshd_config already has an AllowUsers line. Add '$userName' to it manually, or the key may be usable for other administrators."
  }
} else {
  $content = ($config.TrimEnd() + "`r`n`r`n# WoLDock power control`r`nAllowUsers $userName`r`n").TrimStart()
  [System.IO.File]::WriteAllText($sshdConfig, $content, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Restricted SSH logins to '$userName'."
}

# ---- firewall ------------------------------------------------------------
$rule = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue
if ($rule) {
  Enable-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' | Out-Null
} else {
  New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' `
    -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
}

Restart-Service sshd

Write-Host ''
Write-Host 'WoLDock power control is ready.'
Write-Host "  SSH user: $userName"
Write-Host '  Port:     22'
Write-Host ''
Write-Host "Use '$userName' as the SSH user in the WoLDock power settings."
