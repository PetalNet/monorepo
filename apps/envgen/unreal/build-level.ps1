<#
.SYNOPSIS
Builds the host project against one engine install and regenerates the level from a build manifest.

.EXAMPLE
./build-level.ps1 -EngineRoot 'C:\Program Files\Epic Games\UE_5.8' -WorkDir C:\envgen\Host58 -Manifest C:\envgen\build\site\build.json

The project is copied into WorkDir so that each engine version compiles into its own directory and
the source tree stays clean. -ExtraPlugin adds a plugin directory from outside this repository, and
-DroneClass names the pawn from it that the walker can swap to. For a flight player, pass
-ProjectAirSimPluginZip with the official Project AirSim v1.1.0 Windows UE 5.8 plugin ZIP.
#>
param(
	[Parameter(Mandatory)] [string] $EngineRoot,
	[Parameter(Mandatory)] [string] $WorkDir,
	[string] $Manifest,
	[string] $Materials,
	[string[]] $ExtraPlugin = @(),
	[string] $DroneClass,
	[string] $ProjectAirSimPluginZip,
	[switch] $InternalBuild,
	[switch] $SkipCompile,
	[int] $TimeoutSeconds = 3600
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($Manifest) {
	$inputManifest = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
	$restricted = $inputManifest.internal_only -isnot [bool] -or $inputManifest.internal_only -or -not $inputManifest.sources
	foreach ($source in $inputManifest.sources.PSObject.Properties.Value) {
		if ($source.internal_only -or $source.license_conflict) { $restricted = $true }
	}
	if ($restricted -and -not $InternalBuild) { throw 'Internal or unclassified manifest. Rebuild from permitted sources, or pass -InternalBuild for private use.' }
	if (-not $InternalBuild -and (Test-Path $WorkDir) -and (Get-ChildItem -LiteralPath $WorkDir -Force | Select-Object -First 1)) {
		throw 'Use a fresh work directory for a distributable level; existing files have no verified source history.'
	}
}

# Copying plugins or configuration changes the cook inputs even when no level build follows.
$receipt = Join-Path $WorkDir 'Saved\EnvGen\build_receipt.json'
if (Test-Path -LiteralPath $receipt) { Remove-Item -LiteralPath $receipt -ErrorAction Stop }

function Copy-Tree([string] $From, [string] $To) {
	robocopy $From $To /E /NFL /NDL /NJH /NJS /NP | Out-Null
	# robocopy reports success as 0 to 7; 8 and above mean something was not copied.
	if ($LASTEXITCODE -ge 8) { throw "copying $From to $To failed (robocopy $LASTEXITCODE)" }
}

$version = Get-Content (Join-Path $EngineRoot 'Engine\Build\Build.version') -Raw | ConvertFrom-Json
$association = "$($version.MajorVersion).$($version.MinorVersion)"
Write-Host "engine $association.$($version.PatchVersion) at $EngineRoot"

if ($ProjectAirSimPluginZip) {
	if ($association -ne '5.8' -or $DroneClass -or -not $Manifest -or $InternalBuild -or $SkipCompile) {
		throw 'The Project AirSim flight build needs UE 5.8, a shareable manifest, and a fresh compiled host; omit DroneClass, InternalBuild and SkipCompile.'
	}
	$flightPluginHash = (Get-FileHash -LiteralPath $ProjectAirSimPluginZip -Algorithm SHA256).Hash
	if ($flightPluginHash -ne '8cfc3cf5a35d24e773f6e713bdea49b2d2d0f4b7381ccec4ca0a5af483ab3f05') {
		throw 'Expected the official Project AirSim v1.1.0 Windows UE 5.8 plugin ZIP.'
	}
}

New-Item -ItemType Directory -Force $WorkDir | Out-Null
Copy-Tree (Join-Path $here 'Host') $WorkDir
Copy-Tree (Join-Path $here 'Plugins') (Join-Path $WorkDir 'Plugins')
foreach ($plugin in $ExtraPlugin) {
	Copy-Tree $plugin (Join-Path $WorkDir "Plugins\$(Split-Path -Leaf $plugin)")
}

$project = Join-Path $WorkDir 'EnvGenHost.uproject'
$descriptor = Get-Content $project -Raw | ConvertFrom-Json
$descriptor.EngineAssociation = $association
if ($ProjectAirSimPluginZip) {
	Expand-Archive -LiteralPath $ProjectAirSimPluginZip -DestinationPath $WorkDir
	$descriptor.Plugins += [pscustomobject]@{ Name = 'ProjectAirSim'; Enabled = $true }
	$gameMode = '/Script/ProjectAirSim.ProjectAirSimGameMode'
	$engineConfig = Join-Path $WorkDir 'Config\DefaultEngine.ini'
	(Get-Content -LiteralPath $engineConfig -Raw).Replace('/Script/EnvGen.EnvGenGameMode', $gameMode) |
		Set-Content -LiteralPath $engineConfig -Encoding ascii
	Add-Content -LiteralPath (Join-Path $WorkDir 'Config\DefaultGame.ini') -Value @'

[/Script/UnrealEd.ProjectPackagingSettings]
+DirectoriesToAlwaysCook=(Path="/ProjectAirSim")
+DirectoriesToAlwaysCook=(Path="/Drone")
'@
}
$descriptor | ConvertTo-Json -Depth 8 | Set-Content $project -Encoding ascii

if ($DroneClass) {
	Add-Content (Join-Path $WorkDir 'Config\DefaultGame.ini') "`n[/Script/EnvGen.EnvGenWalker]`nDroneClass=$DroneClass"
}

if (-not $SkipCompile) {
	& (Join-Path $EngineRoot 'Engine\Build\BatchFiles\Build.bat') EnvGenHostEditor Win64 Development "-project=$project" -waitmutex
	if ($LASTEXITCODE -ne 0) { throw "compile failed ($LASTEXITCODE)" }
}

if ($Manifest) {
	if (-not $Materials) { throw 'a level build needs -Materials, the directory fetch-materials.ps1 filled' }
	# The editor changes its working directory, so it needs an absolute path.
	$manifestPath = (Resolve-Path $Manifest).Path

	# The full editor, not a commandlet: the engine merges Landscape edit layers on the GPU over several frames.
	$editor = Join-Path $EngineRoot 'Engine\Binaries\Win64\UnrealEditor-Cmd.exe'
	$arguments = @("`"$project`"", "-EnvGenManifest=`"$manifestPath`"", "-EnvGenMaterials=`"$((Resolve-Path $Materials).Path)`"", '-RenderOffscreen', '-unattended', '-nosplash', '-nopause', '-stdout')
	if ($InternalBuild) { $arguments += '-EnvGenInternalBuild' }
	if ($ProjectAirSimPluginZip) { $arguments += "-EnvGenGameMode=$gameMode", '-EnvGenTrueNorth' }
	$process = Start-Process $editor -ArgumentList $arguments -PassThru -NoNewWindow
	# Windows PowerShell only reports ExitCode for a process whose handle was read before it exited.
	$null = $process.Handle
	if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
		$process.Kill()
		throw "the level build did not finish within $TimeoutSeconds s"
	}
	if (Test-Path $receipt) { Get-Content $receipt }
	if ($null -eq $process.ExitCode -or $process.ExitCode -ne 0) { throw "the level build failed (exit code '$($process.ExitCode)')" }
	if (-not (Test-Path $receipt)) { throw 'the editor exited without building the level: no receipt was written' }
	$result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
	if ($result.succeeded -isnot [bool] -or -not $result.succeeded) { throw 'unsuccessful level build receipt' }
	if ($ProjectAirSimPluginZip) {
		if ($result.game_mode -ne $gameMode) { throw 'The saved level did not select the Project AirSim GameMode.' }
		$result | Add-Member -NotePropertyName project_airsim_plugin_zip_sha256 -NotePropertyValue $flightPluginHash
	}
	$result | Add-Member -NotePropertyName internal_only -NotePropertyValue ([bool]$InternalBuild) -Force
	if (-not $InternalBuild) {
		. (Join-Path $here 'level-content.ps1')
		$result | Add-Member -NotePropertyName content_sha256 -NotePropertyValue @(Get-LevelContent $WorkDir)
		$result | Add-Member -NotePropertyName manifest_sha256 -NotePropertyValue (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
	}
	$result | ConvertTo-Json -Depth 32 | Set-Content -LiteralPath $receipt -Encoding UTF8
}
