param([switch]$TestAudio)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$culture=[Globalization.CultureInfo]::GetCultureInfo('en-US')
$engine=[System.Speech.Recognition.SpeechRecognitionEngine]::new($culture)
$spec=Get-Content -Raw (Join-Path $PSScriptRoot 'wake.json') | ConvertFrom-Json
$phrases=[Collections.Generic.List[string]]::new()
foreach($prefix in $spec.wake){$phrases.Add($prefix)}
foreach($cmd in $spec.commands.PSObject.Properties.Value){
  foreach($phrase in $cmd){
    $phrases.Add($phrase)
    foreach($prefix in $spec.wake){$phrases.Add("$prefix $phrase")}
  }
}
$grammar=[System.Speech.Recognition.GrammarBuilder]::new()
$grammar.Culture=$culture
$grammar.Append([System.Speech.Recognition.Choices]::new($phrases.ToArray()))
$engine.LoadGrammar([System.Speech.Recognition.Grammar]::new($grammar))
try {
 if($TestAudio){
   $voice=[System.Speech.Synthesis.SpeechSynthesizer]::new()
   foreach($text in 'hey stella','hey stella open notepad','open calculator','stop'){
    $stream=[IO.MemoryStream]::new()
    $voice.SetOutputToWaveStream($stream)
    $voice.Speak($text)
    $voice.SetOutputToNull()
    $stream.Position=0
    $engine.SetInputToWaveStream($stream)
    $r=$engine.Recognize()
    Write-Output "$text => $($r.Text) $($r.Confidence)"
    $engine.SetInputToNull()
    $stream.Dispose()
   }
   $voice.Dispose()
   exit
 }
 $engine.InitialSilenceTimeout=[TimeSpan]::Zero
 $engine.BabbleTimeout=[TimeSpan]::FromSeconds(2)
 $engine.EndSilenceTimeout=[TimeSpan]::FromMilliseconds(120)
 $engine.EndSilenceTimeoutAmbiguous=[TimeSpan]::FromMilliseconds(180)
 $engine.SetInputToDefaultAudioDevice()
 $sub=Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier 'StellaWake'
 $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
 [Console]::WriteLine('READY')
 [Console]::Out.Flush()
 while($true){
   $ev=Wait-Event -SourceIdentifier 'StellaWake' -Timeout 1
   if($null -eq $ev){continue}
   Remove-Event -EventIdentifier $ev.EventIdentifier -ErrorAction SilentlyContinue
   $r=$ev.SourceEventArgs.Result
   if($null -ne $r -and $r.Confidence -ge 0.56){
     [Console]::WriteLine('HEARD '+$r.Text)
     [Console]::Out.Flush()
   }
 }
} finally {
 if($sub){Unregister-Event -SourceIdentifier 'StellaWake' -ErrorAction SilentlyContinue}
 try{$engine.RecognizeAsyncCancel()}catch{}
 $engine.Dispose()
}
