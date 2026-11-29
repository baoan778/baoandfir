# Fetch the English DFIR writeup repos into kb/corpus/.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/kb-fetch-github.ps1
#
# Sources (markdown only; images are ignored):
#   htb-sherlocks   github.com/abubakar-shahid/HackTheBox-Sherlocks-Writeups
#   htb-misc        github.com/momenbasel/htb-writeups (sherlocks/challenges/resources)
#   cyberdefenders  github.com/ManhVD2004/SOC-BlueTeam-WriteUp
#   soc-lab         github.com/Sweatzer/Lab-WriteUps
#
# git clone works for the small repos; the two larger ones are fetched as an
# archive zip because clone hit "invalid index-pack output" on them.
$ErrorActionPreference = 'Continue'
$root = Join-Path $PSScriptRoot '..\kb\corpus'
$tmp = Join-Path $env:TEMP 'kb-github'
New-Item -ItemType Directory -Force $tmp | Out-Null

function Get-ZipRoot($dir) {
  if (Get-ChildItem $dir -Filter *.md -ErrorAction SilentlyContinue) { return $dir }
  $sub = Get-ChildItem $dir -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($sub) { return $sub.FullName }
  return $dir
}

function Copy-MdTree($srcRoot, $dst) {
  $src = $srcRoot
  $baseLen = $src.Length + 1
  $n = 0
  Get-ChildItem $src -Recurse -Filter *.md -ErrorAction SilentlyContinue | ForEach-Object {
    $rel = $_.FullName.Substring($baseLen)
    $out = Join-Path $dst $rel
    New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
    Copy-Item -LiteralPath $_.FullName -Destination $out -Force
    $n++
  }
  return $n
}

function Get-Archive($name, $url) {
  $dir = Join-Path $tmp $name
  if (Test-Path $dir) { return $dir }
  $zip = "$dir.zip"
  & curl.exe -sS -L --max-time 240 --speed-limit 100 --speed-time 30 -o $zip "$url/archive/HEAD.zip" 2>$null
  if ((Test-Path $zip) -and ((Get-Item $zip).Length -gt 1000)) {
    New-Item -ItemType Directory -Force $dir | Out-Null
    & 7z x -y -o"$dir" $zip 2>&1 | Out-Null
  }
  return $dir
}

function Reset-Dir($p) {
  if (Test-Path $p) { Remove-Item -Recurse -Force $p }
  New-Item -ItemType Directory -Force $p | Out-Null
}

# 1) HTB Sherlocks (small)
$d = Join-Path $tmp 'sherlocks'
if (-not (Test-Path $d)) { git clone --depth 1 https://github.com/abubakar-shahid/HackTheBox-Sherlocks-Writeups $d 2>$null | Out-Null }
$dst = Join-Path $root 'htb-sherlocks'; Reset-Dir $dst
$c1 = Copy-MdTree $d $dst

# 2) momenbasel/htb-writeups: only the DFIR-relevant subdirectories
$d = Join-Path $tmp 'htb-writeups'
if (-not (Test-Path $d)) { git clone --depth 1 https://github.com/momenbasel/htb-writeups $d 2>$null | Out-Null }
$base = Join-Path $root 'htb-misc'; Reset-Dir $base
$c2 = 0
foreach ($sub in @('sherlocks', 'challenges', 'resources')) {
  $src = Join-Path $d $sub
  if (Test-Path $src) { $c2 += (Copy-MdTree $src (Join-Path $base $sub)) }
}

# 3) CyberDefenders + SOC/DFIR (larger: archive zip)
$d = Get-Archive 'soc-blue' 'https://github.com/ManhVD2004/SOC-BlueTeam-WriteUp'
$dst = Join-Path $root 'cyberdefenders'; Reset-Dir $dst
$c3 = Copy-MdTree (Get-ZipRoot $d) $dst

# 4) SOC/DFIR lab: only the defensive writeups (pentest/home-lab trees are red-team noise)
$d = Get-Archive 'lab-writeups' 'https://github.com/Sweatzer/Lab-WriteUps'
$base = Join-Path $root 'soc-lab'; Reset-Dir $base
$c4 = 0
$srcRoot = Get-ZipRoot $d
foreach ($sub in @('00-Featured-Enterprise-Assessment', 'Defensive-Writeups')) {
  $src = Join-Path $srcRoot $sub
  if (Test-Path $src) { $c4 += (Copy-MdTree $src (Join-Path $base $sub)) }
}

Write-Host "copied sherlocks=$c1 htb-misc=$c2 cyberdefenders=$c3 soc-lab=$c4"
Write-Host "next: node tools/kb-build.mjs"
