' Agent Bridge launcher without a console window.
' Double-click it: open the last conversation or choose a project for a new conversation.
' Arguments are passed to the server, e.g.:  wscript "Agent Bridge.vbs" --resume
' Stop or restart the app from the buttons at the top of the page. Server output goes to logs\server.log.
Option Explicit

Dim sh, fso, dir, args, i, a, logDir, cmd, hasCwd, hasResume

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

If sh.Run("wscript.exe """ & dir & "\bin\check-node.vbs""", 0, True) <> 0 Then WScript.Quit 1

args = ""
hasCwd = False
hasResume = False
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  If a = "--cwd" Then hasCwd = True
  If a = "--resume" Then hasResume = True
  args = args & " """ & a & """"
Next

If Not hasCwd And Not hasResume Then args = args & " --resume"

logDir = dir & "\logs"
If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir

' Run node directly (hidden). The server writes logs\server.log itself (--log-file).
cmd = "node """ & dir & "\bin\agent-bridge.mjs""" & args & " --hidden --log-file """ & logDir & "\server.log"""
sh.Run cmd, 0, False
