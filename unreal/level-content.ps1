function Get-LevelContent([string] $WorkDir) {
	$root = (Resolve-Path -LiteralPath $WorkDir).Path
	foreach ($dir in 'Content', 'Plugins', 'Config') {
		$path = Join-Path $root $dir
		if (-not (Test-Path -LiteralPath $path)) { continue }
		Get-ChildItem -LiteralPath $path -Recurse -File -Force | Where-Object {
			$dir -ne 'Plugins' -or $_.FullName -notmatch '\\(Intermediate|Saved|Binaries)\\'
		} | ForEach-Object {
			$relative = $_.FullName.Substring($root.Length + 1)
			"$relative $((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
		}
	}
}
