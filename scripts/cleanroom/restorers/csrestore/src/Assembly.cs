// Built with bare csc, a program has no target framework recorded, and .NET Framework then runs
// it with its oldest behaviour: paths starting \\?\ throw, and so do paths past 260 characters.
// Naming the framework here turns the current path handling on.
using System.Reflection;
using System.Runtime.Versioning;

[assembly: TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]
[assembly: AssemblyTitle("s3cab-restore")]
[assembly: AssemblyDescription("An independent restorer for the s3cab storage format, written from its spec alone")]
