#!/usr/bin/env pwsh
$ErrorActionPreference = "Stop"

Write-Host "==> Initial build"
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "==> Starting watchers"

$packages = @(
  "types", "platform", "config", "redaction", "observability",
  "storage", "git", "pi-runner", "approval", "discord", "core", "cli"
)

$jobs = @()
try {
  foreach ($pkg in $packages) {
    $jobs += Start-Job -ScriptBlock {
      param($p)
      Set-Location "packages/$p"
      npm run dev
    } -ArgumentList $pkg
  }
  Wait-Job -Job $jobs | Out-Null
  Receive-Job -Job $jobs
}
finally {
  Stop-Job -Job $jobs -ErrorAction SilentlyContinue
  Remove-Job -Job $jobs -ErrorAction SilentlyContinue
}
