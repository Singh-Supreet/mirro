/** Voice → sticky notes using the browser's Web Speech API (no server cost). */
export function voiceSupported() {
  return typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function startVoice(onPhrase: (text: string) => void, onInterim: (text: string) => void, onEnd: (err?: string) => void) {
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || 'en-US';
  rec.onresult = (e: any) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) {
        // "next" / "new note" splits phrases into separate stickies
        for (const part of String(r[0].transcript).split(/\b(?:next note|new note|next)\b/i)) {
          const t = part.trim();
          if (t) onPhrase(t.charAt(0).toUpperCase() + t.slice(1));
        }
      } else interim += r[0].transcript;
    }
    onInterim(interim);
  };
  rec.onerror = (e: any) => onEnd(e.error === 'not-allowed' ? 'Microphone permission was denied.' : `Voice input stopped: ${e.error}`);
  rec.onend = () => onEnd();
  rec.start();
  return () => rec.stop();
}
