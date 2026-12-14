param(
  [long]$SinceMs = 0,
  [int]$Days = 14,
  [string]$OutPath = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not $OutPath) {
  $OutPath = Join-Path (Split-Path $PSScriptRoot -Parent) "data\outlook.json"
}

if ($SinceMs -gt 0) {
  $sinceUtc = [DateTimeOffset]::FromUnixTimeMilliseconds($SinceMs).UtcDateTime
} else {
  $sinceUtc = [DateTime]::UtcNow.AddDays(-$Days)
}

function To-UtcIso([datetime]$dt) {
  return $dt.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
}

function Get-PropSafe($item, $tag) {
  try { return [string]$item.PropertyAccessor.GetProperty($tag) } catch { return "" }
}

$outlook = $null
try {
  $outlook = New-Object -ComObject Outlook.Application
} catch {
  [Console]::Error.WriteLine("Outlook COM を起動できません: " + $_.Exception.Message)
  exit 2
}

$ns = $null
try { $ns = $outlook.GetNamespace("MAPI") } catch {
  [Console]::Error.WriteLine("MAPI 名前空間を取得できません: " + $_.Exception.Message)
  exit 3
}

$itemsOut = New-Object System.Collections.ArrayList
$accountsOut = New-Object System.Collections.ArrayList

foreach ($acct in $ns.Accounts) {
  $smtp = ""
  try { $smtp = [string]$acct.SmtpAddress } catch {}
  if (-not $smtp) { try { $smtp = [string]$acct.UserName } catch {} }
  if (-not $smtp) { $smtp = [string]$acct.DisplayName }
  $display = [string]$acct.DisplayName
  $null = $accountsOut.Add(@{ id = $smtp; name = $display })

  $store = $null
  try { $store = $acct.DeliveryStore } catch { $store = $null }
  if (-not $store) { continue }

  foreach ($spec in @(@{ Folder = 6; Kind = "inbox" }, @{ Folder = 5; Kind = "sent" })) {
    $folder = $null
    try { $folder = $store.GetDefaultFolder($spec.Folder) } catch { $folder = $null }
    if (-not $folder) { continue }

    $items = $folder.Items
    if ($spec.Kind -eq "inbox") {
      $items.Sort("[ReceivedTime]", $true)
    } else {
      $items.Sort("[SentOn]", $true)
    }

    $it = $items.GetFirst()
    $count = 0
    while ($it -and $count -lt 600) {
      $count++
      try {
        if ([int]$it.Class -ne 43) { $it = $items.GetNext(); continue }

        if ($spec.Kind -eq "inbox") {
          $when = [datetime]$it.ReceivedTime
        } else {
          $when = [datetime]$it.SentOn
        }
        if ($when.ToUniversalTime() -lt $sinceUtc) { break }

        $headers = ""
        try {
          $headers = [string]$it.PropertyAccessor.GetProperty("http://schemas.microsoft.com/mapi/proptag/0x007D001F")
        } catch {}

        $fromEmail = ""
        try { $fromEmail = [string]$it.SenderEmailAddress } catch {}
        if ($fromEmail -like "/O=*" -or $fromEmail -like "/o=*") { $fromEmail = "" }
        $smtpFrom = Get-PropSafe $it "http://schemas.microsoft.com/mapi/proptag/0x5D01001F"
        if ($smtpFrom) { $fromEmail = $smtpFrom }

        $senderName = ""
        try { $senderName = [string]$it.SenderName } catch {}

        $subject = ""
        try { $subject = [string]$it.Subject } catch {}
        if (-not $subject) { $subject = "(件名なし)" }

        $topic = ""
        try { $topic = [string]$it.ConversationTopic } catch {}
        if (-not $topic) { $topic = $subject }

        $bulk = $false
        if ($headers -match "(?im)^(list-unsubscribe|list-id|precedence:\s*(bulk|junk|list)|auto-submitted:\s*(auto|auto-replied))") { $bulk = $true }
        if (-not $bulk -and $headers -match "(?im)^x-(campaign|mailchimp|sendgrid|saashub)") { $bulk = $true }
        if (-not $bulk -and ($senderName -match "(?i)no-?reply|newsletter|メルマガ|配信|notification|notifications")) { $bulk = $true }
        if (-not $bulk -and ($fromEmail -match "(?i)no-?reply|newsletter|magazine|@(mail\.)?yahoo\.|@.*\.sendgrid\.net|@.*\.mailchimp")) { $bulk = $true }
        if (-not $bulk -and ($subject -match "メルマガ|おすすめ情報|配信停止|週刊|ニュースレター")) { $bulk = $true }

        $preview = ""
        try {
          $body = [string]$it.Body
          if ($body) {
            $preview = ($body -replace "\s+", " ").Trim()
            if ($preview.Length -gt 280) { $preview = $preview.Substring(0, 280) + "…" }
          }
        } catch {}

        $to = ""
        try { $to = [string]$it.To } catch {}
        $unread = $false
        try { $unread = [bool]$it.Unread } catch {}
        $attachments = 0
        try { $attachments = [int]$it.Attachments.Count } catch {}
        $entryId = ""
        try { $entryId = [string]$it.EntryID } catch {}

        if (-not $entryId) { $it = $items.GetNext(); continue }

        $null = $itemsOut.Add(@{
          id          = "$smtp|$($spec.Kind)|$entryId"
          account     = $smtp
          accountName = $display
          folder      = $spec.Kind
          time        = (To-UtcIso $when)
          subject     = $subject
          topic       = $topic
          from        = $senderName
          fromEmail   = $fromEmail
          to          = $to
          preview     = $preview
          bulk        = $bulk
          unread      = $unread
          attachments = $attachments
        })
      } catch {
        # 個別アイテムの失敗は無視して継続
      }
      $it = $items.GetNext()
    }
  }
}

$payload = @{
  generatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  sinceMs     = $SinceMs
  accounts    = $accountsOut
  items       = $itemsOut
}

$json = $payload | ConvertTo-Json -Depth 6 -Compress
$dir = Split-Path $OutPath -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$tmp = "$OutPath.tmp"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($tmp, $json, $utf8)
Move-Item -Force $tmp $OutPath

Write-Output ("OK items=" + $itemsOut.Count + " accounts=" + $accountsOut.Count)
