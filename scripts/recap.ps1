<#
.SYNOPSIS
  Builds a compact digest of a previous Claude Code conversation so Claude can
  summarise it and point out anything left pending.

.DESCRIPTION
  Claude Code stores every conversation as a JSONL transcript under
  ~/.claude/projects/<encoded-working-directory>/<session-id>.jsonl.
  Those files can be hundreds of MB, so this script streams one and prints only
  what matters: the user's prompts, Claude's replies, the last todo list, edited
  files, and how the session ended.

  It only reads files. It never modifies or uploads anything.

.EXAMPLE
  recap.ps1                       # last conversation for the current folder
  recap.ps1 -Nth 2                # the one before that
  recap.ps1 -Project my-app       # last conversation in a project matching "my-app"
  recap.ps1 -All                  # last conversation in any project
  recap.ps1 -List                 # list recent conversations for the current folder
  recap.ps1 -List -All            # list recent conversations everywhere
#>
[CmdletBinding()]
param(
    [string]$Cwd = (Get-Location).Path,
    [string]$Project = '',
    [string]$ExcludeSession = '',
    [int]$Nth = 1,
    [switch]$List,
    [switch]$All,
    [switch]$IncludeCurrent,
    [int]$MaxChars = 45000
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

$MaxLineChars = 1500000     # longer lines are tool output or images, never prose
$TailBytes = 262144

# ---------- helpers ----------

function Get-ProjectsRoot {
    if ($env:CLAUDE_CONFIG_DIR) { $base = $env:CLAUDE_CONFIG_DIR } else { $base = Join-Path $HOME '.claude' }
    return (Join-Path $base 'projects')
}

function ConvertTo-ProjectKey([string]$path) {
    $p = $path.TrimEnd('\', '/')
    return ($p -replace '[^A-Za-z0-9]', '-')
}

function Open-SharedReader([string]$path) {
    # ReadWrite share: the transcript may belong to a session that is still running.
    $fs = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    return $fs
}

function ConvertTo-LocalTime($value) {
    if ($null -eq $value -or $value -eq '') { return $null }
    try {
        if ($value -is [datetime]) { return $value.ToLocalTime() }
        return ([datetime]::Parse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)).ToLocalTime()
    } catch { return $null }
}

function Format-Time($dt) {
    if ($null -eq $dt) { return '?' }
    return $dt.ToString('dd MMM yyyy HH:mm', [Globalization.CultureInfo]::InvariantCulture)
}

function Limit-Text([string]$s, [int]$n) {
    if ($null -eq $s) { return '' }
    if ($s.Length -le $n) { return $s }
    return $s.Substring(0, $n) + " ...[+$($s.Length - $n) chars cut]"
}

function ConvertFrom-JsonString([string]$raw) {
    try { return [string](('"' + $raw + '"') | ConvertFrom-Json) } catch { return $raw }
}

function Get-TailInfo([System.IO.FileInfo]$file) {
    $info = @{ Last = $null; Title = ''; LastPrompt = '' }
    try {
        $fs = Open-SharedReader $file.FullName
        try {
            $len = $fs.Length
            $take = [Math]::Min($len, [long]$TailBytes)
            [void]$fs.Seek($len - $take, [System.IO.SeekOrigin]::Begin)
            $buf = New-Object byte[] $take
            $read = 0
            while ($read -lt $take) {
                $r = $fs.Read($buf, $read, $take - $read)
                if ($r -le 0) { break }
                $read += $r
            }
            $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $read)
        } finally { $fs.Dispose() }

        $m = [regex]::Matches($text, '"timestamp":"([^"]+)"')
        if ($m.Count -gt 0) { $info.Last = ConvertTo-LocalTime $m[$m.Count - 1].Groups[1].Value }
        $m = [regex]::Matches($text, '"aiTitle":"((?:[^"\\]|\\.)*)"')
        if ($m.Count -gt 0) { $info.Title = ConvertFrom-JsonString $m[$m.Count - 1].Groups[1].Value }
        $m = [regex]::Matches($text, '"lastPrompt":"((?:[^"\\]|\\.)*)"')
        if ($m.Count -gt 0) { $info.LastPrompt = ConvertFrom-JsonString $m[$m.Count - 1].Groups[1].Value }
    } catch { }
    if ($null -eq $info.Last) { $info.Last = $file.LastWriteTime }
    return $info
}

function Get-UserText($content) {
    if ($null -eq $content) { return '' }
    if ($content -is [string]) { $text = $content }
    else {
        $parts = @()
        foreach ($b in $content) {
            if ($b.type -eq 'text') { $parts += [string]$b.text }
            elseif ($b.type -eq 'image') { $parts += '[image attached]' }
            elseif ($b.type -eq 'document') { $parts += '[document attached]' }
        }
        $text = $parts -join "`n"
    }
    $text = [regex]::Replace($text, '(?s)<system-reminder>.*?</system-reminder>', '')
    $text = $text.Trim()
    if ($text -eq '') { return '' }

    $cmd = [regex]::Match($text, '(?s)<command-name>(.*?)</command-name>')
    if ($cmd.Success) {
        $cmdArgs = [regex]::Match($text, '(?s)<command-args>(.*?)</command-args>')
        $out = $cmd.Groups[1].Value.Trim()
        if ($cmdArgs.Success -and $cmdArgs.Groups[1].Value.Trim() -ne '') { $out += ' ' + $cmdArgs.Groups[1].Value.Trim() }
        return "(slash command) $out"
    }
    # Harness-generated messages that are stored with role "user" but were not typed by the person.
    if ($text -match '^(<task-notification>|<local-command-|<bash-stdout>|<bash-stderr>|Caveat: The messages below)') { return '' }
    return $text
}

function Get-ToolLine($block) {
    $name = [string]$block.name
    $in = $block.input
    $detail = ''
    if ($null -ne $in) {
        foreach ($key in 'file_path', 'notebook_path', 'command', 'description', 'pattern', 'url', 'skill', 'query', 'prompt', 'subject') {
            $v = $in.$key
            if ($null -ne $v -and [string]$v -ne '') {
                $detail = (([string]$v) -replace '\s+', ' ')
                break
            }
        }
    }
    return ($name + ': ' + (Limit-Text $detail 160)).TrimEnd(' ', ':')
}

# ---------- digest of one transcript ----------

function Get-Digest([System.IO.FileInfo]$file) {
    $d = @{
        Id = $file.BaseName; Path = $file.FullName; SizeMB = [Math]::Round($file.Length / 1MB, 1)
        Title = ''; Cwd = ''; Branch = ''; First = $null; Last = $null
        Entries = New-Object System.Collections.ArrayList
        Compact = ''; CompactCount = 0
        Prompts = 0; Replies = 0
        Tools = @{}; Files = New-Object System.Collections.ArrayList
        RecentTools = New-Object System.Collections.ArrayList
        Todos = $null; TaskCalls = New-Object System.Collections.ArrayList
        LastKind = ''; LastTool = ''; Interrupted = $false
    }

    $fs = Open-SharedReader $file.FullName
    $reader = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
    try {
        while ($null -ne ($line = $reader.ReadLine())) {
            if ($line.Length -gt $MaxLineChars -or $line.Length -lt 20) { continue }

            if ($line.Contains('"aiTitle"') -and $line.Contains('"type":"ai-title"')) {
                $m = [regex]::Match($line, '"aiTitle":"((?:[^"\\]|\\.)*)"')
                if ($m.Success) { $d.Title = ConvertFrom-JsonString $m.Groups[1].Value }
                continue
            }

            $isUser = $line.Contains('"type":"user"')
            $isAssistant = $line.Contains('"type":"assistant"')
            if (-not ($isUser -or $isAssistant)) { continue }
            if ($line.Contains('"isSidechain":true')) { continue }

            # Tool results are bulky and add nothing to a recap; note them and move on.
            if ($line.Contains('"tool_use_id":')) { $d.LastKind = 'tool-result'; continue }

            try { $o = $line | ConvertFrom-Json } catch { continue }
            if ($o.type -ne 'user' -and $o.type -ne 'assistant') { continue }
            if ($o.isSidechain) { continue }

            $ts = ConvertTo-LocalTime $o.timestamp
            if ($o.cwd) { $d.Cwd = [string]$o.cwd }
            if ($o.gitBranch) { $d.Branch = [string]$o.gitBranch }

            if ($o.type -eq 'user') {
                if ($o.isCompactSummary) {
                    # Everything before a compaction is covered by its summary.
                    $text = Get-UserText $o.message.content
                    if ($text -ne '') {
                        $d.Compact = $text
                        $d.CompactCount++
                        $d.Entries.Clear()
                    }
                    continue
                }
                if ($o.isMeta) { continue }
                $text = Get-UserText $o.message.content
                if ($text -eq '') { continue }
                # Asking for a recap is not itself a conversation worth recapping.
                if ($text -match '^\(slash command\) /?(session-recap:)?recap\b') { continue }
                if ($null -ne $ts) { if ($null -eq $d.First) { $d.First = $ts }; $d.Last = $ts }
                if ($text -like '*[[]Request interrupted by user*') {
                    $d.Interrupted = $true
                    $d.LastKind = 'interrupted'
                } else {
                    $d.Interrupted = $false
                    $d.Prompts++
                    $d.LastKind = 'user-prompt'
                }
                [void]$d.Entries.Add(@{ Role = 'USER'; Time = $ts; Text = $text })
            }
            else {
                if ($null -ne $ts) { if ($null -eq $d.First) { $d.First = $ts }; $d.Last = $ts }
                foreach ($b in $o.message.content) {
                    if ($b.type -eq 'text') {
                        $text = ([string]$b.text).Trim()
                        if ($text -eq '') { continue }
                        $d.Replies++
                        $d.LastKind = 'assistant-text'
                        [void]$d.Entries.Add(@{ Role = 'CLAUDE'; Time = $ts; Text = $text })
                    }
                    elseif ($b.type -eq 'tool_use') {
                        $name = [string]$b.name
                        $d.Tools[$name] = 1 + [int]$d.Tools[$name]
                        $d.LastKind = 'tool-call'
                        $d.LastTool = Get-ToolLine $b
                        [void]$d.RecentTools.Add($d.LastTool)
                        if ($d.RecentTools.Count -gt 12) { $d.RecentTools.RemoveAt(0) }

                        if ($name -eq 'Edit' -or $name -eq 'Write' -or $name -eq 'NotebookEdit') {
                            $fp = [string]$b.input.file_path
                            if (-not $fp) { $fp = [string]$b.input.notebook_path }
                            if ($fp -and -not $d.Files.Contains($fp)) { [void]$d.Files.Add($fp) }
                        }
                        elseif ($name -eq 'TodoWrite' -and $null -ne $b.input.todos) {
                            $d.Todos = $b.input.todos
                        }
                        elseif ($name -eq 'TaskCreate' -or $name -eq 'TaskUpdate') {
                            try {
                                $json = ($b.input | ConvertTo-Json -Compress -Depth 4)
                                [void]$d.TaskCalls.Add($name + ' ' + (Limit-Text $json 300))
                                if ($d.TaskCalls.Count -gt 40) { $d.TaskCalls.RemoveAt(0) }
                            } catch { }
                        }
                    }
                }
            }
        }
    } finally {
        $reader.Dispose()
        $fs.Dispose()
    }
    return $d
}

function Write-Digest($d) {
    $out = New-Object System.Text.StringBuilder
    function Add([string]$s) { [void]$out.AppendLine($s) }

    $title = $d.Title
    if (-not $title) { $title = '(untitled)' }

    Add '# Previous conversation digest'
    Add ''
    Add "- Title: $title"
    Add "- Project folder: $($d.Cwd)"
    if ($d.Branch -and $d.Branch -ne 'HEAD') { Add "- Git branch: $($d.Branch)" }
    Add "- Started: $(Format-Time $d.First)"
    Add "- Last activity: $(Format-Time $d.Last)"
    Add "- Size: $($d.Prompts) user prompts, $($d.Replies) Claude replies"
    Add "- Session id: $($d.Id)"
    Add "- Transcript: $($d.Path) ($($d.SizeMB) MB)"

    switch ($d.LastKind) {
        'assistant-text' { $ended = 'Claude gave a final text reply (normal end of a turn).' }
        'user-prompt'    { $ended = 'ENDED ON A USER PROMPT WITH NO REPLY RECORDED - the last request was probably never handled.' }
        'tool-call'      { $ended = "ENDED IN THE MIDDLE OF A TOOL CALL ($($d.LastTool)) - work was probably cut off before it finished." }
        'tool-result'    { $ended = 'ENDED RIGHT AFTER A TOOL RESULT, before Claude replied - work was probably cut off mid-task.' }
        'interrupted'    { $ended = 'THE USER INTERRUPTED CLAUDE and nothing followed - whatever was in progress is unfinished.' }
        default          { $ended = 'unknown' }
    }
    Add "- How it ended: $ended"
    Add ''

    if ($d.Compact) {
        Add "## Earlier part of the conversation (auto-summary written when the context was compacted, $($d.CompactCount)x)"
        Add ''
        Add (Limit-Text $d.Compact 9000)
        Add ''
    }

    # Budget: newest content is worth the most. The last three replies stay long.
    $entries = @($d.Entries)
    $replyIdx = @()
    for ($i = 0; $i -lt $entries.Count; $i++) { if ($entries[$i].Role -eq 'CLAUDE') { $replyIdx += $i } }
    $keepLong = @{}
    $replyIdx | Select-Object -Last 3 | ForEach-Object { $keepLong[$_] = $true }

    $rendered = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $entries.Count; $i++) {
        $e = $entries[$i]
        if ($e.Role -eq 'USER') { $cap = 1500 } elseif ($keepLong[$i]) { $cap = 6000 } else { $cap = 1200 }
        [void]$rendered.Add(@{ Role = $e.Role; Text = "[$(Format-Time $e.Time)] $($e.Role): $(Limit-Text $e.Text $cap)"; Protected = [bool]$keepLong[$i] })
    }

    $total = 0
    foreach ($r in $rendered) { $total += $r.Text.Length }
    $droppedReplies = 0
    $droppedPrompts = 0
    # 1) drop the oldest Claude replies, 2) then the oldest user prompts.
    foreach ($role in 'CLAUDE', 'USER') {
        for ($i = 0; $i -lt $rendered.Count -and $total -gt $MaxChars; $i++) {
            $r = $rendered[$i]
            if ($null -eq $r -or $r.Role -ne $role -or $r.Protected) { continue }
            if ($role -eq 'USER' -and $i -ge ($rendered.Count - 12)) { break }
            $total -= $r.Text.Length
            $rendered[$i] = $null
            if ($role -eq 'CLAUDE') { $droppedReplies++ } else { $droppedPrompts++ }
        }
    }

    Add '## Conversation (oldest first)'
    Add ''
    if ($droppedReplies -gt 0 -or $droppedPrompts -gt 0) {
        Add "(To stay short, $droppedReplies older Claude replies and $droppedPrompts older user prompts were left out. Read the transcript file for the full text.)"
        Add ''
    }
    foreach ($r in $rendered) {
        if ($null -eq $r) { continue }
        Add $r.Text
        Add ''
    }

    if ($null -ne $d.Todos) {
        Add '## Todo list as it stood at the end'
        Add ''
        foreach ($t in $d.Todos) {
            $status = [string]$t.status
            $mark = '[ ]'
            if ($status -eq 'completed') { $mark = '[x]' } elseif ($status -eq 'in_progress') { $mark = '[~]' }
            Add "- $mark $($t.content) ($status)"
        }
        Add ''
    }
    if ($d.TaskCalls.Count -gt 0) {
        Add '## Task tracker calls (oldest first; later updates override earlier ones)'
        Add ''
        foreach ($t in $d.TaskCalls) { Add "- $t" }
        Add ''
    }
    if ($d.Files.Count -gt 0) {
        Add "## Files Claude edited or created ($($d.Files.Count))"
        Add ''
        $d.Files | Select-Object -First 60 | ForEach-Object { Add "- $_" }
        if ($d.Files.Count -gt 60) { Add "- ... and $($d.Files.Count - 60) more" }
        Add ''
    }
    if ($d.Tools.Count -gt 0) {
        $toolSummary = ($d.Tools.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 15 | ForEach-Object { "$($_.Key) x$($_.Value)" }) -join ', '
        Add '## Tool activity'
        Add ''
        Add "- Totals: $toolSummary"
        Add '- Last tool calls (oldest first):'
        foreach ($t in $d.RecentTools) { Add "  - $t" }
        Add ''
    }
    [Console]::Out.Write($out.ToString())
}

# ---------- pick the project folder(s) ----------

$root = Get-ProjectsRoot
if (-not (Test-Path -LiteralPath $root)) {
    Write-Output "NO_HISTORY: Claude Code's history folder was not found at $root."
    exit 0
}
$allDirs = @(Get-ChildItem -LiteralPath $root -Directory)
$scope = ''
$dirs = @()

if ($All) {
    $dirs = $allDirs
    $scope = 'all projects'
}
elseif ($Project) {
    $key = ConvertTo-ProjectKey $Project
    $dirs = @($allDirs | Where-Object { $_.Name -like "*$key*" })
    $scope = "projects matching '$Project'"
    if ($dirs.Count -eq 0) {
        Write-Output "NO_MATCH: no project matches '$Project'. Known projects:"
        $allDirs | ForEach-Object { Write-Output "- $($_.Name)" }
        exit 0
    }
}
else {
    # The current folder, or the nearest parent folder that has history.
    $probe = $Cwd
    while ($probe) {
        $candidate = Join-Path $root (ConvertTo-ProjectKey $probe)
        if ((Test-Path -LiteralPath $candidate) -and @(Get-ChildItem -LiteralPath $candidate -Filter *.jsonl -File).Count -gt 0) {
            $dirs = @(Get-Item -LiteralPath $candidate)
            $scope = $probe
            break
        }
        $parent = Split-Path -Path $probe -Parent
        if (-not $parent -or $parent -eq $probe) { break }
        $probe = $parent
    }
    if (-not $scope) { $scope = $Cwd }
}

$files = @()
foreach ($dir in $dirs) { $files += @(Get-ChildItem -LiteralPath $dir.FullName -Filter *.jsonl -File) }

if ($ExcludeSession) {
    $files = @($files | Where-Object { $_.BaseName -ne $ExcludeSession })
}
elseif (-not $IncludeCurrent -and $files.Count -gt 0) {
    # No session id given: assume a transcript written in the last 30 seconds is the conversation asking.
    $newest = $files | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (((Get-Date) - $newest.LastWriteTime).TotalSeconds -lt 30) {
        $files = @($files | Where-Object { $_.FullName -ne $newest.FullName })
    }
}

$sessions = @($files | ForEach-Object {
    $tail = Get-TailInfo $_
    New-Object psobject -Property @{ File = $_; Last = $tail.Last; Title = $tail.Title; LastPrompt = $tail.LastPrompt }
} | Sort-Object Last -Descending)

if ($sessions.Count -eq 0) {
    Write-Output "NO_PREVIOUS: no earlier conversation found for $scope."
    if (-not $All -and -not $Project) {
        Write-Output 'Projects that do have history (use -Project <name> or -All):'
        $allDirs | Where-Object { @(Get-ChildItem -LiteralPath $_.FullName -Filter *.jsonl -File).Count -gt 0 } | ForEach-Object { Write-Output "- $($_.Name)" }
    }
    exit 0
}

# ---------- list mode ----------

if ($List) {
    Write-Output "# Recent conversations for $scope (newest first)"
    Write-Output ''
    $n = 0
    foreach ($s in ($sessions | Select-Object -First 25)) {
        $n++
        $title = $s.Title
        if (-not $title) { $title = '(untitled)' }
        $lp = ''
        if ($s.LastPrompt) { $lp = ' | last prompt: ' + (Limit-Text (($s.LastPrompt) -replace '\s+', ' ') 100) }
        $sizeMB = [Math]::Round($s.File.Length / 1MB, 1)
        Write-Output "$n. [$(Format-Time $s.Last)] $title | project: $($s.File.Directory.Name) | $sizeMB MB$lp"
    }
    Write-Output ''
    Write-Output 'Numbers match -Nth (1 = most recent), except that conversations with no user prompt are skipped.'
    exit 0
}

# ---------- digest mode ----------

if ($Nth -lt 1) { $Nth = 1 }
$seen = 0
foreach ($s in $sessions) {
    $digest = Get-Digest $s.File
    if ($digest.Prompts -eq 0) { continue }    # empty or automated session
    $seen++
    if ($seen -lt $Nth) { continue }
    if (-not $digest.Title) { $digest.Title = $s.Title }
    Write-Digest $digest
    exit 0
}

Write-Output "NO_PREVIOUS: only $seen earlier conversation(s) with real prompts exist for $scope, so number $Nth does not exist."
exit 0
