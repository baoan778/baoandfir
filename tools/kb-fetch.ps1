# Fetch the Xidian DFIR writeup corpus with curl.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/kb-fetch.ps1
#
# Why curl instead of tools/kb-fetch.mjs: on this machine the Node fetch path
# stalled on the Gitea server; curl with --speed-limit/--speed-time survives the
# slow first bytes and retries. Already-complete files are skipped, so re-running
# is cheap. Pure ASCII on purpose (Windows PowerShell 5.1 reads BOM-less UTF-8
# as ANSI).
$ErrorActionPreference = 'Continue'
$dir = Join-Path $PSScriptRoot '..\kb\corpus\xidian'
$base = 'https://forensics.xidian.edu.cn/git/XD-Forensics/Wiki/raw/branch/master/docs/writeups'
$log = Join-Path $env:TEMP 'kb-fetch.log'

$files = @(
  @{ n = 'ChanganCup2019.md'; s = 41227 },
  @{ n = 'ChanganCup2020.md'; s = 13610 },
  @{ n = 'ChanganCup2021.md'; s = 72159 },
  @{ n = 'ChanganCup2022.md'; s = 63917 },
  @{ n = 'Edu2025.md'; s = 20960 },
  @{ n = 'FIC2025Final.md'; s = 151174 },
  @{ n = 'FIC2025Preliminary.md'; s = 42878 },
  @{ n = 'FIC2026Preliminary.md'; s = 118904 },
  @{ n = 'Longxin2024.md'; s = 70023 },
  @{ n = 'Longxin2025.md'; s = 93699 },
  @{ n = 'MeiyaCup2020Group.md'; s = 20355 },
  @{ n = 'MeiyaCup2021Group.md'; s = 42773 },
  @{ n = 'MeiyaCup2021Individual.md'; s = 27494 },
  @{ n = 'MeiyaCup2022Group.md'; s = 70306 },
  @{ n = 'MeiyaCup2022Individual.md'; s = 28119 },
  @{ n = 'MeiyaCup2023Group.md'; s = 100911 },
  @{ n = 'MeiyaCup2023Individual.md'; s = 56115 },
  @{ n = 'MeiyaCup2024Group.md'; s = 83539 },
  @{ n = 'MeiyaCup2024Individual.md'; s = 58614 },
  @{ n = 'MeiyaCup2025Group.md'; s = 162543 },
  @{ n = 'MeiyaCup2025Individual.md'; s = 104471 },
  @{ n = 'PGS2023Preliminary.md'; s = 49655 },
  @{ n = 'PGS2024Final.md'; s = 80083 },
  @{ n = 'PGS2024Preliminary.md'; s = 62008 },
  @{ n = 'PGS2025Final.md'; s = 50470 },
  @{ n = 'PGS2025Preliminary.md'; s = 104593 },
  @{ n = 'PGS2026Preliminary.md'; s = 156534 },
  @{ n = 'Pinghang2025.md'; s = 53903 },
  @{ n = 'Pinghang2026.md'; s = 72677 },
  @{ n = 'Shuzheng2025Preliminary.md'; s = 131562 },
  @{ n = 'XieZhi2025.md'; s = 42280 },
  @{ n = 'ZKSS2021.md'; s = 17854 },
  @{ n = 'ZKSS2023.md'; s = 32086 },
  @{ n = 'ZKSS2024.md'; s = 22093 }
)

New-Item -ItemType Directory -Force $dir | Out-Null
"start $(Get-Date -Format o) dir=$dir" | Out-File -Append -Encoding utf8 $log
$ok = 0; $skip = 0; $fail = 0
foreach ($f in $files) {
  $out = Join-Path $dir $f.n
  $len = 0
  if (Test-Path -LiteralPath $out) { $len = (Get-Item -LiteralPath $out).Length }
  if ($len -ge [int]($f.s * 0.95)) { $skip++; continue }
  $good = $false
  for ($i = 1; $i -le 3; $i++) {
    "[$(Get-Date -Format o)] fetch $($f.n) try $i" | Out-File -Append -Encoding utf8 $log
    & curl.exe -sS -L --max-time 120 --speed-limit 200 --speed-time 25 -o $out "$base/$($f.n)" 2>> $log
    if ((Test-Path -LiteralPath $out) -and ((Get-Item -LiteralPath $out).Length -ge [int]($f.s * 0.95))) { $good = $true; break }
  }
  if ($good) { $ok++ } else { $fail++; if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force } }
}
$count = (Get-ChildItem -LiteralPath $dir -Filter *.md | Measure-Object -Property Length -Sum)
"done $(Get-Date -Format o) ok=$ok skip=$skip fail=$fail files=$($count.Count) bytes=$($count.Sum)" | Out-File -Append -Encoding utf8 $log
Write-Host "ok=$ok skip=$skip fail=$fail files=$($count.Count)"
