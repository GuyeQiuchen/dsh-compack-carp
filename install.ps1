# Install into the desktop profile: copy the package, register the dependency
# and the bundle, and disable the vcc engine it replaces. Idempotent; backs up
# first.
#
# Why a copy instead of a junction: the host only resolves @deepseek-ai/* for
# packages that physically live in the profile. A junction loads but the
# engine silently never activates (verified 2026-11-19 on Windows).
#
# Usage: .\install.ps1            # desktop profile
#        .\install.ps1 -Profile x # another profile name
# Keep this file ASCII-only: PowerShell 5.1 reads BOM-less files as ANSI.

param(
  [string]$Profile = 'desktop'
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$userHome = $env:USERPROFILE
if (-not $userHome) { $userHome = $env:HOME }
if (-not $userHome) { throw 'cannot resolve the user home directory' }

$profileDir = Join-Path $userHome ('.dsh\profiles\' + $Profile)
$pkgPath = Join-Path $profileDir 'package.json'
$patchPath = Join-Path $profileDir 'cordis.patch.yml'
$modDir = Join-Path $profileDir 'node_modules'
$storeDir = Join-Path $profileDir 'local-packages'
$storeCopy = Join-Path $storeDir 'dsh-compack-carp'
$target = Join-Path $modDir 'dsh-compack-carp'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not (Test-Path $pkgPath)) { throw "profile not found: $pkgPath" }

# 1) back up the two files we edit
Copy-Item $pkgPath "$pkgPath.bak-$stamp" -Force
if (Test-Path $patchPath) {
  Copy-Item $patchPath "$patchPath.bak-$stamp" -Force
  Write-Host "backup: package.json.bak-$stamp, cordis.patch.yml.bak-$stamp"
} else {
  Write-Host "backup: package.json.bak-$stamp (no cordis.patch.yml yet)"
}

# 2) keep an own copy inside the profile; the dependency points here, so the
#    folder you downloaded from can be deleted afterwards
if (-not (Test-Path $storeDir)) { New-Item -ItemType Directory -Path $storeDir -Force | Out-Null }
if (-not (Test-Path $storeCopy)) { New-Item -ItemType Directory -Path $storeCopy -Force | Out-Null }
robocopy $here $storeCopy /MIR /NFL /NDL /NJH /NJS /NP /XD node_modules .git | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy to local-packages failed with $LASTEXITCODE" }
Write-Host "stored: $storeCopy"

# 2) copy the package into node_modules as a real directory
if (-not (Test-Path $modDir)) { New-Item -ItemType Directory -Path $modDir -Force | Out-Null }
$existing = Get-Item $target -ErrorAction SilentlyContinue
if ($existing -and $existing.LinkType -in @('SymbolicLink','Junction')) { Remove-Item $target -Recurse -Force }
if (-not (Test-Path $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
$rcArgs = @(
  $here, $target,
  '/MIR', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP',
  '/XF', '*.bak*', 'loaded.txt', 'load-error.txt', 'index.full.js*',
  '/XD', 'node_modules', '.git'
)
robocopy @rcArgs | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with $LASTEXITCODE" }
Write-Host "copied: $here -> $target"
# Since 0.4.29 the engine and compiler live inside this package. Fail here
# instead of leaving a silently inactive engine after the next restart.
foreach ($rel in @('lib/engine/base.js', 'lib/compiler/render.js', 'lib/host.js')) {
  if (-not (Test-Path (Join-Path $target $rel))) { throw "install: missing $rel" }
}

# 3) package.json: dependency + bundle entry
$pkg = Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $pkg.dependencies) { $pkg | Add-Member -NotePropertyName 'dependencies' -NotePropertyValue ([pscustomobject]@{}) }
$deps = $pkg.dependencies
if (-not ($deps.PSObject.Properties.Name -contains 'dsh-compack-carp')) {
  $deps | Add-Member -NotePropertyName 'dsh-compack-carp' -NotePropertyValue "link:$($storeCopy -replace '\\','/')"
  Write-Host "dep: dsh-compack-carp added"
}
if (-not $pkg.dsh) { $pkg | Add-Member -NotePropertyName 'dsh' -NotePropertyValue ([pscustomobject]@{}) }
if (-not $pkg.dsh.profile) { $pkg.dsh | Add-Member -NotePropertyName 'profile' -NotePropertyValue ([pscustomobject]@{}) }
$bundles = @($pkg.dsh.profile.bundles)
if ($bundles -notcontains 'dsh-compack-carp') {
  $idx = [array]::IndexOf($bundles, 'dsh-compaction-vcc')
  if ($idx -lt 0) { $bundles += 'dsh-compack-carp' }
  else {
    # Insert after vcc via List.Insert. The old slice ($idx+1)..($Count-1) is a
    # descending range when vcc is the last element, which duplicated vcc.
    $list = [System.Collections.Generic.List[object]]::new($bundles)
    $list.Insert($idx + 1, 'dsh-compack-carp')
    $bundles = $list.ToArray()
  }
  $pkg.dsh.profile.bundles = $bundles
  Write-Host "bundle: dsh-compack-carp added after dsh-compaction-vcc"
}
[System.IO.File]::WriteAllText($pkgPath, ($pkg | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))

# 4) cordis.patch.yml: ONLY disable the other compaction engines here.
#    The jiyu row itself is inserted by the bundle shipped in this package;
#    adding a second copy would duplicate the id (DSH rejects duplicate ids).
#    A fresh profile may not have this file yet; skip when absent.
if (Test-Path $patchPath) {
  $patch = [System.IO.File]::ReadAllText($patchPath, [System.Text.Encoding]::UTF8)
  if ($patch.Length -lt 100) { throw "cordis.patch.yml looks empty ($($patch.Length) chars); aborting" }
  # Flip an explicit disabled: false, and insert disabled: true when the vcc row
  # has no disabled field (default-enabled). The old regex only matched the
  # explicit-false form, leaving a default-enabled vcc running alongside jiyu.
  $patch = $patch -replace "(?m)^(- id: compaction-vcc\r?\n  disabled: )false", '${1}true'
  $patch = $patch -replace "(?m)^(- id: compaction-vcc)(\r?\n)(?!  disabled:)", '${1}${2}  disabled: true${2}'
  [System.IO.File]::WriteAllText($patchPath, $patch, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "patch: existing vcc row disabled (jiyu row comes from the bundle)"
} else {
  Write-Host "patch: no cordis.patch.yml yet; skipped (bundle provides the row)"
}

# 5) a link: dependency makes pnpm rewrite the directory into a symlink the
# next time any plugin is installed. Keep the copy authoritative afterwards.
Write-Host ""
Write-Host "done. Restart DSH to apply."
Write-Host "If you install other plugins later, re-run this script so this package stays a real directory."
