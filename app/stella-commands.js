// "Hey Stella, …" typed or heard: drop the wake words before matching.
const { wake } = require("./wake.json");
const names = [...new Set(wake.map((w) => w.split(" ").slice(1).join(" ")))];
const prefix = new RegExp(
  "^(?:(?:hey|hi|hello|okay|ok) )?(?:" + names.join("|") + ")[ ,]+",
  "i",
);
function translateCommand(s, platform = process.platform) {
  const command = s.trimStart().replace(prefix, "");
  if (/^type /i.test(command)) return command;
  const raw = command.trimEnd();
  const exact = {
    "neeche karo": "scroll down",
    "upar karo": "scroll up",
    "agla tab": "next tab",
    "pichla tab": "previous tab",
    "numbers dikhao": "show numbers",
    "नंबर दिखाओ": "show numbers",
    "नीचे करो": "scroll down",
    "ऊपर करो": "scroll up",
    "naya tab": "new tab",
    "left click": "click",
    "left click karo": "click",
    "click karo": "click",
    "right click karo": "right click",
    "double click karo": "double click",
    "neeche scroll karo": "scroll down",
    "niche scroll karo": "scroll down",
    "scroll down karo": "scroll down",
    "upar scroll karo": "scroll up",
    "scroll up karo": "scroll up",
    "नीचे स्क्रॉल करो": "scroll down",
    "ऊपर स्क्रॉल करो": "scroll up",
    "राइट क्लिक करो": "right click",
    "लेफ्ट क्लिक करो": "click",
  };
  const clean = raw.toLowerCase().replace(/[.!?।]+$/u, "");
  if (Object.hasOwn(exact, clean)) return exact[clean];
  // Win+D shows the desktop. Windows only: on a Mac, Cmd+D duplicates files.
  if (
    platform === "win32" &&
    /^(?:(?:windows|window|win)(?: ?\+ ?| )d(?: key| button)? (?:dabao|daba do|daba de|dabado|press karo|press kar do|press kar de)|(?:desktop|डेस्कटॉप) (?:dikhao|dikha do|dikhado|pe jao|par jao|दिखाओ)|(?:sab|sabhi|saari|sari|saare|sare) (?:windows? )?minimi[sz]e (?:karo|kar do|kar de)|show (?:the )?desktop|go to (?:the )?desktop|minimi[sz]e (?:all|everything)(?: windows)?)$/u.test(
      clean,
    )
  )
    return "press meta+d";
  return raw
    .replace(
      /^(?:ab |phir |अब |फिर )?(notepad|(?:google )?chrome|calculator|settings|कैलकुलेटर|(?:गूगल )?क्रोम) (?:ko |को )?(kholo|khol lo|khol do|open karo|open kar do|खोलो|खोल लो|खोल दो)[.!?।]?$/i,
      "open $1",
    )
    .replace(/^open कैलकुलेटर$/, "open calculator")
    .replace(/^open (?:(?:गूगल )?क्रोम|google chrome)$/i, "open chrome")
    .replace(/^(likho|लिखो|type karo) +/i, "type ")
    .replace(/^(\d+) pe click karo$/i, "click $1");
}
function search(s, previous) {
  let text = s
    .trim()
    .replace(prefix, "")
    .replace(/^you tube\b/i, "youtube");
  text = text.replace(/^(?:usmein|usme|ab) (youtube|google) /i, "$1 ");
  if (/^google chrome\b/i.test(text)) return;
  if (/^search (youtube|google)$/i.test(text)) return "query";
  const home =
    /^(?:open |launch )?(youtube|google)(?: (?:ko )?(?:kholo|khol do|open karo|open kar do|खोलो))?[.!?]?$/i.exec(
      text,
    );
  if (home) return "https://www." + home[1].toLowerCase() + ".com/";
  const reversed = /^search (?:for )?(.+?) on (youtube|google)$/i.exec(text);
  if (reversed) text = reversed[2] + " " + reversed[1];
  if (previous && !/^(?:search )?(youtube|google)\b/i.test(text)) {
    const follow =
      /^(?:ab )?(?:usmein |usme |wahan )?(?:search (?:for )?(.+)|(.+?) search (?:karo|kar do))$/i.exec(
        text,
      );
    if (follow) text = previous + " " + (follow[1] || follow[2]);
  }
  const match =
    /^(?:search )?(youtube|google)(?: par| pe| mein| me| for)? (.+)$/i.exec(
      text,
    );
  if (!match) return;
  if (/^(?:search|search karo|search kar do)$/i.test(match[2])) return "query";
  const query = match[2]
    .replace(/^search (?:for )?/i, "")
    .replace(/ search (?:karo|kar do)$/i, "")
    .trim();
  if (!query || query.length > 300) return "query";
  const yt = match[1].toLowerCase() === "youtube";
  return (
    (yt
      ? "https://www.youtube.com/results?search_query="
      : "https://www.google.com/search?q=") +
    encodeURIComponent(query.toWellFormed())
  );
}
module.exports = { translateCommand, search };
