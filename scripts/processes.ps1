function Get-SwitchProcesses {
    $browserBridge = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ShadowBot/support_X64/Chrome/ShadowBot.ChromeBridge.exe'
    @(Get-Process -Name 'ShadowBot*', 'opencode' -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -ne 'shadowbot-pi' -and ($_.ProcessName -ne 'ShadowBot.ChromeBridge' -or $_.Path -ne $browserBridge)
    })
}

function Get-ShadowBotExitTargets([string]$Directory) {
    $root = [IO.Path]::GetFullPath($Directory).TrimEnd('\') + '\'
    $support = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ShadowBot'
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    foreach ($process in Get-Process) {
        if ($process.SessionId -ne $session -or $process.ProcessName -eq 'shadowbot-pi') { continue }
        $path = $process.Path
        if (!$path) { continue }
        if ($path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
            $relative = $path.Substring($root.Length)
            if ($relative -match '^shadowbot-\d+(\.\d+)+\\' -or $relative -match '^ShadowBot[^\\]*\.exe$') { $process }
        } elseif ($process.ProcessName -like 'ShadowBot*' -and
            $path -ne (Join-Path $support 'support_X64/Chrome/ShadowBot.ChromeBridge.exe') -and
            ($path.StartsWith((Join-Path $support 'support_X86\'), [StringComparison]::OrdinalIgnoreCase) -or
             $path.StartsWith((Join-Path $support 'support_X64\'), [StringComparison]::OrdinalIgnoreCase))) { $process }
    }
}

function Stop-ShadowBotForSwitch([string]$Directory) {
    $targets = @(Get-ShadowBotExitTargets $Directory)
    $errors = @()
    foreach ($process in $targets) {
        try {
            if (!$process.HasExited) { $process.Kill() }
        } catch {
            if (!$process.HasExited) { $errors += "$($process.ProcessName) ($($process.Id)): $($_.Exception.Message)" }
        }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = @(@(Get-SwitchProcesses) + @(Get-ShadowBotExitTargets $Directory) | Sort-Object Id -Unique)
        if (!$remaining.Count) { return @{ message = $(if ($targets.Count) { '影刀已退出。' } else { '影刀已经关闭。' }) } }
        if ($errors.Count -or $timer.ElapsedMilliseconds -ge 1800) { break }
        Start-Sleep -Milliseconds 200
    } while ($true)
    $names = ($remaining | ForEach-Object { "$($_.ProcessName) ($($_.Id))" }) -join '、'
    throw "仍在运行：$names。$($errors -join '；')"
}

function Open-SwitchWaitControl([string]$Name, [switch]$Create) {
    $control = @{ Name = $Name }
    try {
        foreach ($key in 'Waiting', 'Cancel', 'Stopped') {
            $control[$key] = if ($Create) {
                [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, "$Name-$key")
            } else { [Threading.EventWaitHandle]::OpenExisting("$Name-$key") }
        }
        return $control
    } catch {
        Close-SwitchWaitControl $control
        throw
    }
}

function Close-SwitchWaitControl($Control) {
    foreach ($key in 'Waiting', 'Cancel', 'Stopped') {
        if ($Control[$key]) { $Control[$key].Dispose() }
    }
}

function Wait-SwitchProcesses([switch]$Wait, [int]$TimeoutSeconds = 300) {
    # The UI owns these events. Only this first, pre-mutation wait can acknowledge
    # cancellation; repair may wait again after it has already changed the install.
    $control = $null
    if ($env:SHADOWBOT_SWITCH_WAIT_CONTROL) {
        $control = Open-SwitchWaitControl $env:SHADOWBOT_SWITCH_WAIT_CONTROL
        $env:SHADOWBOT_SWITCH_WAIT_CONTROL = $null
    }
    try {
        $running = @(Get-SwitchProcesses)
        if (!$running.Count) { return }
        Write-Host '需要先退出影刀：保存工作后从托盘退出影刀，并关闭下面这些进程。'
        Write-Host ($running | Select-Object Id, ProcessName, Path | Format-Table | Out-String).TrimEnd()
        if (!$Wait) { throw '影刀还在运行。退出后重新运行这条命令，或加上 --wait 自动等待。' }
        Write-Host "正在等待影刀退出（最多 $TimeoutSeconds 秒）… 也可以在控制台的 Harness → 影刀中点击「强制退出影刀」。"
        $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
        if ($control) { [void]$control.Waiting.Set() }
        while ($true) {
            if ($control -and $control.Cancel.WaitOne(0)) {
                [void]$control.Stopped.Set()
                throw '已停止等待，没有切换。'
            }
            if (!@(Get-SwitchProcesses).Count) { return }
            if ([DateTime]::UtcNow -ge $deadline) { throw '等待影刀退出超时，还没有切换。退出影刀后重新运行这条命令。' }
            Start-Sleep -Milliseconds 500
        }
    } finally {
        if ($control) {
            [void]$control.Waiting.Reset()
            Close-SwitchWaitControl $control
        }
    }
}

function Assert-SwitchProcessesStopped {
    if (@(Get-SwitchProcesses).Count) { throw '影刀或 OpenCode 再次启动，已停止切换。请退出后重试。' }
}
