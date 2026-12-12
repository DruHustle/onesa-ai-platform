"use client";

import {useEffect, useRef, useState, useSyncExternalStore} from "react";
import {useText} from "../lib/i18n";

type Result = {isFinal: boolean; [index: number]: {transcript: string}};
type RecognitionEvent = {resultIndex: number; results: ArrayLike<Result>};
type BrowserRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: {error: string}) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionWindow = Window & {
  SpeechRecognition?: new () => BrowserRecognition;
  webkitSpeechRecognition?: new () => BrowserRecognition;
};

const subscribeBrowserCapability = () => () => {};
const unavailableOnServer = () => false;
type PolicyDocument = Document & {
  permissionsPolicy?: {allowsFeature(feature: string): boolean};
  featurePolicy?: {allowsFeature(feature: string): boolean};
};
/** False only when this page's own Permissions-Policy is known to block the microphone. */
function microphoneAllowed() {
  const policy = (document as PolicyDocument).permissionsPolicy || (document as PolicyDocument).featurePolicy;
  try { return policy ? policy.allowsFeature("microphone") : true; }
  catch { return true; }
}
function canTranscribe() {
  if (typeof window === "undefined") return false;
  const browser = window as RecognitionWindow;
  return Boolean(browser.SpeechRecognition || browser.webkitSpeechRecognition) && microphoneAllowed();
}
function canSpeak() {
  return typeof window !== "undefined" &&
    "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

export function SpeechDictation({
  language, disabled, onTranscript,
}: {
  language: string;
  disabled: boolean;
  onTranscript: (text: string) => void;
}) {
  const t = useText();
  const supported = useSyncExternalStore(subscribeBrowserCapability, canTranscribe, unavailableOnServer);
  const [listening, setListening] = useState(false);
  const [notice, setNotice] = useState("");
  const recognizer = useRef<BrowserRecognition | null>(null);
  const deadline = useRef<ReturnType<typeof setTimeout> | null>(null);
  const delivered = useRef(new Set<number>());

  useEffect(() => {
    return () => {
      if (deadline.current) clearTimeout(deadline.current);
      recognizer.current?.abort();
      recognizer.current = null;
    };
  }, []);
  useEffect(() => {
    if (disabled && recognizer.current) recognizer.current.abort();
  }, [disabled]);

  function stop() {
    recognizer.current?.stop();
    setNotice(t("Finishing dictation…", "Diktat wird abgeschlossen…"));
  }
  function start() {
    if (disabled || recognizer.current) return;
    const speech = window as RecognitionWindow;
    const Recognition = speech.SpeechRecognition || speech.webkitSpeechRecognition;
    if (!Recognition) {
      setNotice(t("Speech recognition is unavailable in this browser.", "Spracherkennung ist in diesem Browser nicht verfügbar."));
      return;
    }
    const current = new Recognition();
    current.lang = language;
    current.continuous = false;
    current.interimResults = false;
    current.maxAlternatives = 1;
    delivered.current.clear();
    current.onresult = event => {
      if (recognizer.current !== current) return;
      const words: string[] = [];
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal && !delivered.current.has(i)) {
          delivered.current.add(i);
          const sentence = result[0]?.transcript?.trim();
          if (sentence) words.push(sentence);
        }
      }
      if (words.length) {
        onTranscript(words.join(" "));
        setNotice(t("Transcript added. Review and edit it before sending.", "Text eingefügt. Prüfen und bearbeiten Sie ihn vor dem Senden."));
      }
    };
    current.onerror = event => {
      if (recognizer.current !== current || event.error === "aborted") return;
      setNotice(event.error === "not-allowed" || event.error === "service-not-allowed"
        ? t("Microphone access was denied by your browser.", "Ihr Browser hat den Mikrofonzugriff verweigert.")
        : t("Dictation failed (" + event.error + "). You can type your message.", "Das Diktat ist fehlgeschlagen (" + event.error + "). Sie können Ihre Nachricht eintippen."));
    };
    current.onend = () => {
      if (deadline.current) clearTimeout(deadline.current);
      deadline.current = null;
      if (recognizer.current === current) recognizer.current = null;
      setListening(false);
    };
    recognizer.current = current;
    setNotice(t("Listening. Your browser may process audio using its speech provider.", "Hört zu. Ihr Browser verarbeitet Audio möglicherweise über seinen Sprachdienst."));
    try {
      current.start();
      setListening(true);
      deadline.current = setTimeout(() => {
        if (recognizer.current === current) {
          current.stop();
          setNotice(t("Dictation ended after 30 seconds. Review your transcript.", "Das Diktat endete nach 30 Sekunden. Prüfen Sie den Text."));
        }
      }, 30000);
    } catch {
      recognizer.current = null;
      setListening(false);
      setNotice(t("Unable to start dictation. Check browser microphone permissions.", "Das Diktat konnte nicht starten. Prüfen Sie die Mikrofonberechtigung im Browser."));
    }
  }
  // A control that can only fail is worse than none: offer dictation only where it can work.
  if (!supported && !listening) return null;
  return (
    <span className="onesa-voice-control onesa-dictation">
      <button type="button" disabled={disabled}
        aria-label={listening ? t("Stop dictation", "Diktat beenden") : t("Dictate message", "Nachricht diktieren")}
        aria-pressed={listening}
        aria-describedby="dictation-notice"
        onClick={listening ? stop : start}>
        {listening ? t("Stop mic", "Mikro aus") : t("🎙 Dictate", "🎙 Diktieren")}
      </button>
      <span id="dictation-notice" className="onesa-voice-notice" role="status" aria-live="polite">
        {notice || (listening ? "" : t("Your browser may send audio to its speech provider.", "Ihr Browser sendet Audio möglicherweise an seinen Sprachdienst."))}
      </span>
    </span>
  );
}

export function SpeechReader({text, language}: {text: string; language: string}) {
  const t = useText();
  const supported = useSyncExternalStore(subscribeBrowserCapability, canSpeak, unavailableOnServer);
  const [status, setStatus] = useState<"idle"|"playing"|"paused">("idle");
  const [rate, setRate] = useState(1);
  const [voiceId, setVoiceId] = useState("");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [error, setError] = useState("");
  const active = useRef<SpeechSynthesisUtterance | null>(null);

  useEffect(() => {
    if (!supported) return;
    const engine = window.speechSynthesis;
    const updateVoices = () => setVoices(engine.getVoices().filter(voice =>
      voice.lang.startsWith(language.slice(0, 2))));
    const frame = requestAnimationFrame(updateVoices);
    engine.addEventListener("voiceschanged", updateVoices);
    return () => {
      cancelAnimationFrame(frame);
      engine.removeEventListener("voiceschanged", updateVoices);
      if (active.current) {
        active.current = null;
        engine.cancel();
      }
    };
  }, [language, supported]);

  function play() {
    if (!supported || !text.trim()) return;
    const engine = window.speechSynthesis;
    engine.cancel();
    active.current = null;
    const utterance = new SpeechSynthesisUtterance(text.slice(0, 12000));
    utterance.lang = language;
    utterance.rate = rate;
    const voice = voices.find(v => v.voiceURI === voiceId);
    if (voice) utterance.voice = voice;
    utterance.onstart = () => { if (active.current === utterance) setStatus("playing"); };
    utterance.onpause = () => { if (active.current === utterance) setStatus("paused"); };
    utterance.onresume = () => { if (active.current === utterance) setStatus("playing"); };
    utterance.onend = () => {
      if (active.current === utterance) { active.current = null; setStatus("idle"); }
    };
    utterance.onerror = () => {
      if (active.current === utterance) {
        active.current = null; setStatus("idle");
        setError(t("Voice playback failed in this browser.", "Die Sprachausgabe ist in diesem Browser fehlgeschlagen."));
      }
    };
    active.current = utterance;
    setError(text.length > 12000
      ? t("Playback is limited to the first 12,000 characters.", "Die Wiedergabe ist auf die ersten 12.000 Zeichen begrenzt.") : "");
    setStatus("playing");
    try { engine.speak(utterance); }
    catch {
      active.current = null;
      setStatus("idle");
      setError(t("Voice playback is unavailable.", "Die Sprachausgabe ist nicht verfügbar."));
    }
  }
  function stop() {
    if (!supported) return;
    active.current = null;
    window.speechSynthesis.cancel();
    setStatus("idle");
  }
  function pause() {
    window.speechSynthesis.pause();
    setStatus("paused");
  }
  function resume() {
    window.speechSynthesis.resume();
    setStatus("playing");
  }
  if (!supported) return null;
  return (
    <div className="onesa-voice-control onesa-reader" role="group" aria-label={t("AI response speech", "Antwort vorlesen")}>
      <button type="button" onClick={play}
        aria-label={status === "idle" ? t("Listen to AI response", "KI-Antwort anhören") : t("Replay AI response", "KI-Antwort erneut abspielen")}>
        {status === "idle" ? t("▶ Listen", "▶ Anhören") : t("↻ Replay", "↻ Wiederholen")}
      </button>
      {status === "playing" && <button type="button" onClick={pause} aria-label={t("Pause speech", "Vorlesen pausieren")}>{t("Pause", "Pause")}</button>}
      {status === "paused" && <button type="button" onClick={resume} aria-label={t("Resume speech", "Vorlesen fortsetzen")}>{t("Resume", "Weiter")}</button>}
      {status !== "idle" && <button type="button" onClick={stop} aria-label={t("Stop speech", "Vorlesen beenden")}>{t("Stop", "Stopp")}</button>}
      <details className="voice-options">
        <summary>{t("Voice options", "Stimmoptionen")}</summary>
        <div>
          <label>{t("Speed", "Tempo")}
            <select aria-label={t("Voice speed", "Sprechtempo")} value={rate} onChange={e => setRate(Number(e.target.value))}>
              <option value="0.75">0.75×</option>
              <option value="1">1×</option>
              <option value="1.25">1.25×</option>
              <option value="1.5">1.5×</option>
            </select>
          </label>
          {voices.length > 0 && <label>{t("Voice", "Stimme")}
            <select aria-label={t("Voice selection", "Stimmauswahl")} value={voiceId} onChange={e => setVoiceId(e.target.value)}>
              <option value="">{t("Browser default", "Browser-Standard")}</option>
              {voices.map(voice => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name}</option>)}
            </select>
          </label>}
          <span className="onesa-voice-notice">{t("Synthetic browser voice. Availability depends on your device.", "Synthetische Browserstimme. Die Verfügbarkeit hängt von Ihrem Gerät ab.")}</span>
        </div>
      </details>
      <span className="onesa-voice-notice" role="status" aria-live="polite">{error}</span>
    </div>
  );
}
