param(
    [Parameter(Mandatory = $true)][string]$Workspace,
    [Parameter(Mandatory = $true)][string]$LocalAddress,
    [Parameter(Mandatory = $true)][string]$RemoteAddress,
    [int]$ListenPort = 10801,
    [int]$InternalPort = 10802,
    [string]$InterfaceAlias = 'WLAN'
)

$ErrorActionPreference = 'Stop'

$taskName = 'SpineMCP'
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$script = "$Workspace\runner\start-spine-http.cmd"
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' -Argument "/c $script" -WorkingDirectory "$Workspace\work"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

$task = Get-ScheduledTask -TaskName $taskName
if ($task.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $taskName
}
$old = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'"
foreach ($proc in $old) {
    if ($proc.CommandLine -like "*$Workspace\runner\serve.py*") {
        Stop-Process -Id $proc.ProcessId -Force
    }
}

$proxy = netsh interface portproxy show v4tov4 | Out-String
$expectedPattern = "0\.0\.0\.0\s+$ListenPort\s+127\.0\.0\.1\s+$InternalPort"
if ($proxy -notmatch $expectedPattern) {
    if ($proxy -match "0\.0\.0\.0\s+$ListenPort") {
        throw "$ListenPort is mapped to another destination; refusing to overwrite it"
    }
    netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$ListenPort connectaddress=127.0.0.1 connectport=$InternalPort
    if ($LASTEXITCODE -ne 0) { throw "Failed to create port proxy on $ListenPort" }
}

$ruleName = "SpineMCP-$ListenPort-LAN"
$rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if (-not $rule) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $ListenPort -LocalAddress $LocalAddress -RemoteAddress $RemoteAddress -InterfaceAlias $InterfaceAlias -Profile Public | Out-Null
}

Start-ScheduledTask -TaskName $taskName
