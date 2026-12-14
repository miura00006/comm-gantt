param([string]$Mode = "protect")

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security

$inputText = [Console]::In.ReadToEnd()
if ($null -eq $inputText) { $inputText = "" }

if ($Mode -eq "protect") {
  $bytes = [Text.Encoding]::UTF8.GetBytes($inputText)
  $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Convert]::ToBase64String($enc)
} else {
  $enc = [Convert]::FromBase64String($inputText.Trim())
  $bytes = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Text.Encoding]::UTF8.GetString($bytes)
}
