param([switch]$RegisterOnly)

$ErrorActionPreference = 'Stop'
$nodeExe = (Get-Command node.exe).Source
$serverPath = Join-Path $PSScriptRoot 'server.cjs'
if ([int](& $nodeExe -p 'process.versions.node.split(".")[0]') -lt 22) { throw 'Node.js 22+ required' }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules/@modelcontextprotocol/sdk/package.json'))) {
    npm.cmd ci --prefix $PSScriptRoot --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'MCP dependency installation failed' }
}
$entries = codex.cmd mcp list --json | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not list MCP servers' }
$entry = $entries | Where-Object { $_.name -eq 'autodl' }
if (-not $entry) {
    codex.cmd mcp add autodl -- $nodeExe $serverPath
    if ($LASTEXITCODE) { throw 'MCP registration failed' }
} elseif ($entry.transport.command -ne $nodeExe -or $entry.transport.args.Count -ne 1 -or $entry.transport.args[0] -ne $serverPath) {
    throw 'A different autodl MCP server already exists. No settings were changed.'
}
if (-not $RegisterOnly) {
    Write-Host 'AutoDL pairing code (keep private, enter only in your local userscript)'
    & $nodeExe (Join-Path $PSScriptRoot 'client.cjs') pair
    if ($LASTEXITCODE) { throw 'Could not start the local AutoDL queue' }
}
