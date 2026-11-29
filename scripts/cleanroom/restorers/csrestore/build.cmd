@echo off
rem Builds s3cab-restore.exe with the C# compiler that ships with Windows, and nothing else.
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize+ /warn:4 /out:"%~dp0s3cab-restore.exe" "%~dp0src\Assembly.cs" "%~dp0src\S3.cs" "%~dp0src\Gzip.cs" "%~dp0src\Text.cs" "%~dp0src\Paths.cs" "%~dp0src\Snapshot.cs" "%~dp0src\Deletions.cs" "%~dp0src\Win32.cs" "%~dp0src\Restore.cs"
