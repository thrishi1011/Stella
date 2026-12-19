param([switch]$TestAudio, [switch]$List)
$ErrorActionPreference = 'Stop'
$WakeThreshold = 0.45
$CommandThreshold = 0.56

function Emit-Error([string]$Code, [string]$Detail = '') {
  $line = if ($Detail) { "ERROR $Code $Detail" } else { "ERROR $Code" }
  [Console]::WriteLine($line)
  [Console]::Out.Flush()
  [Console]::Error.WriteLine($line)
  [Console]::Error.Flush()
}

try {
  Add-Type -AssemblyName System.Speech
} catch {
  Emit-Error 'blocked' $_.Exception.Message
  exit 2
}

$installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
$cultureNames = @($installed | ForEach-Object { $_.Culture.Name })

if ($List) {
  Write-Output ("RECOGNIZERS: " + ($(if ($cultureNames.Count) { $cultureNames -join ', ' } else { '(none)' })))
  try {
    $mics = @(Get-CimInstance -ClassName Win32_SoundDevice -ErrorAction Stop |
      Where-Object { $_.Status -eq 'OK' } |
      ForEach-Object { $_.Name })
    Write-Output ("AUDIO_DEVICES: " + ($(if ($mics.Count) { $mics -join ' | ' } else { '(none)' })))
  } catch {
    Write-Output "AUDIO_DEVICES: (unavailable: $($_.Exception.Message))"
  }
  exit 0
}

# Match app/wake.js pickRecognizer order: en-US, en-IN, en-GB, en-AU, en-CA, then any en-*
$preferred = @('en-US', 'en-IN', 'en-GB', 'en-AU', 'en-CA')
$chosen = $null
foreach ($p in $preferred) {
  $match = $installed | Where-Object { $_.Culture.Name -ieq $p } | Select-Object -First 1
  if ($match) { $chosen = $match; break }
}
if (-not $chosen) {
  $chosen = $installed | Where-Object { $_.Culture.Name -imatch '^en(?:[-_]|$)' } | Select-Object -First 1
}
if (-not $chosen) {
  Emit-Error 'no-recognizer' ($cultureNames -join ',')
  exit 2
}

$culture = $chosen.Culture
try {
  $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($culture)
} catch {
  Emit-Error 'no-recognizer' $_.Exception.Message
  exit 2
}

[Console]::WriteLine("RECOGNIZER $($culture.Name)")
[Console]::Out.Flush()

$spec = Get-Content -Raw (Join-Path $PSScriptRoot 'wake.json') | ConvertFrom-Json
$wakeSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$phrases = [Collections.Generic.List[string]]::new()
foreach ($prefix in $spec.wake) {
  $phrases.Add($prefix)
  [void]$wakeSet.Add($prefix)
}
foreach ($cmd in $spec.commands.PSObject.Properties.Value) {
  foreach ($phrase in $cmd) {
    $phrases.Add($phrase)
    foreach ($prefix in $spec.wake) { $phrases.Add("$prefix $phrase") }
  }
}

$exactBuilder = [System.Speech.Recognition.GrammarBuilder]::new()
$exactBuilder.Culture = $culture
$exactBuilder.Append([System.Speech.Recognition.Choices]::new($phrases.ToArray()))
$exactGrammar = [System.Speech.Recognition.Grammar]::new($exactBuilder)
$exactGrammar.Name = 'exact'
$exactGrammar.Priority = 10
$engine.LoadGrammar($exactGrammar)

# Wildcard grammar enables "Hey Stella <anything>" in one breath.
# Verified on Windows System.Speech: Result.Text is "hey stella ...".
$wildBuilder = [System.Speech.Recognition.GrammarBuilder]::new()
$wildBuilder.Culture = $culture
$wildBuilder.Append([System.Speech.Recognition.Choices]::new([string[]]$spec.wake))
$wildBuilder.AppendWildcard()
$wildGrammar = [System.Speech.Recognition.Grammar]::new($wildBuilder)
$wildGrammar.Name = 'wildcard'
$wildGrammar.Priority = 0
$engine.LoadGrammar($wildGrammar)

$sub = $null
try {
  if ($TestAudio) {
    $voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
    foreach ($text in 'hey stella', 'hey stella open notepad', 'hey stella open settings and go to about', 'open calculator', 'stop') {
      $stream = [IO.MemoryStream]::new()
      $voice.SetOutputToWaveStream($stream)
      $voice.Speak($text)
      $voice.SetOutputToNull()
      $stream.Position = 0
      $engine.SetInputToWaveStream($stream)
      $r = $engine.Recognize()
      $gName = if ($r -and $r.Grammar) { $r.Grammar.Name } else { '-' }
      Write-Output "$text => [$gName] $($r.Text) $($r.Confidence)"
      $engine.SetInputToNull()
      $stream.Dispose()
    }
    $voice.Dispose()
    exit 0
  }
  $engine.InitialSilenceTimeout = [TimeSpan]::Zero
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(2)
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(120)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(180)
  try {
    $engine.SetInputToDefaultAudioDevice()
  } catch {
    $msg = $_.Exception.Message
    if ($msg -imatch 'in use|busy') {
      Emit-Error 'device-busy' $msg
    } else {
      Emit-Error 'no-microphone' $msg
    }
    exit 3
  }
  $sub = Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier 'StellaWake'
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  [Console]::WriteLine('READY')
  [Console]::Out.Flush()
  while ($true) {
    $ev = Wait-Event -SourceIdentifier 'StellaWake' -Timeout 1
    if ($null -eq $ev) { continue }
    Remove-Event -EventIdentifier $ev.EventIdentifier -ErrorAction SilentlyContinue
    $r = $ev.SourceEventArgs.Result
    if ($null -eq $r) { continue }
    $isWake = ($r.Grammar -and $r.Grammar.Name -eq 'wildcard') -or $wakeSet.Contains($r.Text)
    $threshold = if ($isWake) { $WakeThreshold } else { $CommandThreshold }
    if ($r.Confidence -ge $threshold) {
      [Console]::WriteLine('HEARD ' + $r.Text)
      [Console]::Out.Flush()
    }
  }
} catch {
  Emit-Error 'runtime' $_.Exception.Message
  exit 1
} finally {
  if ($sub) { Unregister-Event -SourceIdentifier 'StellaWake' -ErrorAction SilentlyContinue }
  try { $engine.RecognizeAsyncCancel() } catch {}
  $engine.Dispose()
}
