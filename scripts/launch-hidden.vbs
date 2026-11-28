' Windowless launcher for Baton on Windows (GUI subsystem: zero Windows Terminal window).
' Invokes PowerShell 7 (pwsh.exe) with SW_HIDE (0). Never invokes Windows PowerShell 5.1.
'
' Usage:
'   wscript.exe //B //NoLogo launch-hidden.vbs [--wait|--detach] [--script "<path>"] [script args...]
'   --wait   Wait for supervisor exit and propagate its exit code (default; used by Task Scheduler
'            so OS RestartOnFailure tracks the supervisor lifecycle natively).
'   --detach Return immediately after spawning hidden pwsh.exe (used by Startup folder fallback).

Option Explicit

Dim fso, shell, scriptDir, targetScript, waitForExit, i, arg, extraArgs, pwshExe, cmd, exitCode
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
targetScript = fso.BuildPath(scriptDir, "start-daemon.ps1")
waitForExit = True
extraArgs = ""

Function QuoteArg(s)
  Dim clean
  clean = Replace(CStr(s), vbCr, "")
  clean = Replace(clean, vbLf, "")
  QuoteArg = """" & Replace(clean, """", """""") & """"
End Function

Function ResolvePwsh()
  Dim p64, p86, candidate
  p64 = shell.ExpandEnvironmentStrings("%ProgramW6432%")
  If p64 <> "" And p64 <> "%ProgramW6432%" Then
    candidate = fso.BuildPath(p64, "PowerShell\7\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePwsh = candidate
      Exit Function
    End If
  End If
  p86 = shell.ExpandEnvironmentStrings("%ProgramFiles%")
  If p86 <> "" And p86 <> "%ProgramFiles%" Then
    candidate = fso.BuildPath(p86, "PowerShell\7\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePwsh = candidate
      Exit Function
    End If
  End If
  ResolvePwsh = "pwsh.exe"
End Function

i = 0
Do While i < WScript.Arguments.Count
  arg = WScript.Arguments(i)
  If arg = "--wait" Then
    waitForExit = True
  ElseIf arg = "--detach" Then
    waitForExit = False
  ElseIf arg = "--script" And i + 1 < WScript.Arguments.Count Then
    i = i + 1
    targetScript = WScript.Arguments(i)
  Else
    extraArgs = extraArgs & " " & QuoteArg(arg)
  End If
  i = i + 1
Loop

pwshExe = ResolvePwsh()
cmd = QuoteArg(pwshExe) & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & QuoteArg(targetScript) & extraArgs

exitCode = shell.Run(cmd, 0, waitForExit)
If waitForExit Then
  WScript.Quit exitCode
End If
