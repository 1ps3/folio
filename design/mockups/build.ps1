# Builds a self-contained mockup page from src\<Name>.html into out\<Name>.html.
#
# Tokens understood inside a template:
#   {{include:_kit.css}}          -> contents of src\_kit.css (any file in src\)
#   {{icon:lucide/book-open}}     -> the SVG from assets\icons\<set>\<name>.svg, inlined with class="ic"
#   {{img:dracula}}               -> assets\covers\dracula.jpg as a data: URI
#
# Usage:  pwsh -File build.ps1 -Name a-buckram
param([Parameter(Mandatory)][string]$Name)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src  = Join-Path $root "src\$Name.html"
$out  = Join-Path $root "out\$Name.html"
if (-not (Test-Path $src)) { throw "No template at $src" }

$html = [IO.File]::ReadAllText($src)

# 1. includes (one level, resolved first so included files may carry tokens too)
$html = [regex]::Replace($html, '\{\{include:([A-Za-z0-9_.\-]+)\}\}', {
    param($m)
    $p = Join-Path $root ("src\" + $m.Groups[1].Value)
    if (-not (Test-Path $p)) { throw "Missing include: $p" }
    [IO.File]::ReadAllText($p)
})

# 2. icons
$html = [regex]::Replace($html, '\{\{icon:([a-z0-9\-]+)/([a-z0-9\-]+)\}\}', {
    param($m)
    $p = Join-Path $root ("assets\icons\{0}\{1}.svg" -f $m.Groups[1].Value, $m.Groups[2].Value)
    if (-not (Test-Path $p)) { throw "Missing icon: $p" }
    $s = [IO.File]::ReadAllText($p)
    $s = [regex]::Replace($s, '<!--.*?-->', '', [Text.RegularExpressions.RegexOptions]::Singleline)
    $s = [regex]::Replace($s, '\s+', ' ').Trim()
    $s = [regex]::Replace($s, '^<svg\b([^>]*)>', {
        param($t)
        $a = [regex]::Replace($t.Groups[1].Value, '\s(class|width|height|xmlns)="[^"]*"', '')
        '<svg class="ic" aria-hidden="true"' + $a.TrimEnd() + '>'
    })
    $s
})

# 3. cover images
$html = [regex]::Replace($html, '\{\{img:([a-z0-9\-]+)\}\}', {
    param($m)
    $p = Join-Path $root ("assets\covers\{0}.jpg" -f $m.Groups[1].Value)
    if (-not (Test-Path $p)) { throw "Missing image: $p" }
    'data:image/jpeg;base64,' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($p))
})

$left = [regex]::Matches($html, '\{\{[a-z]+:[^}]*\}\}')
if ($left.Count -gt 0) { throw ("Unresolved tokens: " + (($left | ForEach-Object Value | Select-Object -Unique) -join ', ')) }

New-Item -ItemType Directory -Force (Split-Path -Parent $out) | Out-Null
[IO.File]::WriteAllText($out, $html, [Text.UTF8Encoding]::new($false))
"{0}: {1:N0} chars -> {2}" -f $Name, $html.Length, $out
