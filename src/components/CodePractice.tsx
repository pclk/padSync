import { useEffect, useRef, useState } from "react";
import template from "../code-practice/player.html?raw";
import license from "../code-practice/MicroPython-LICENSE.txt?raw";
import runner from "../code-practice/runner.js?raw";
import python from "@micropython/micropython-webassembly-pyscript/micropython.mjs?raw";
import wasm from "@micropython/micropython-webassembly-pyscript/micropython.wasm?url";
import { courseOf, getStudy, saveStudy } from "@/lib/study";
import type { Practice } from "./CourseTool";

function base64(bytes: Uint8Array) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
const encode = (s: string) => base64(new TextEncoder().encode(s));

async function page(practice: Practice, state: string) {
  const py = practice.language === "python";
  let binary = "";
  if (py) {
    const result = await fetch(wasm);
    if (!result.ok) throw Error("Python unavailable");
    binary = base64(new Uint8Array(await result.arrayBuffer()));
  }
  return template
    .replace("__LESSON__", practice.payload)
    .replace("__STATE__", encode(state))
    .replace("__RUNNER__", encode(runner))
    .replace("__PYTHON__", py ? encode("/*\n" + license + "\n*/\n" + python) : "")
    .replace("__WASM__", binary);
}

export default function CodePractice({
  practice,
  courseId,
  notebookId,
}: {
  practice: Practice;
  courseId?: string;
  notebookId?: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [html, setHTML] = useState("");
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let course: string | undefined;
    let pending = "";
    let writes = Promise.resolve();
    const { concept, id } = practice;
    void (async () => {
      course = courseId || (notebookId ? (await courseOf(notebookId))?.id : undefined);
      const study = course && (await getStudy(course, concept));
      const doc = await page(practice, (study && study.data.codePractice) || "");
      if (!disposed) setHTML(doc);
    })().catch(() => {
      if (!disposed) setHTML("error");
    });

    function flush() {
      window.clearTimeout(timer);
      const json = pending,
        key = course;
      pending = "";
      if (!json || !key) return;
      writes = writes
        .then(() =>
          saveStudy(key, concept, (data) => {
            if (data.concept !== concept) throw Error("Study record mismatch");
            return { ...data, codePractice: json };
          }),
        )
        .catch(() => frame.current?.contentWindow?.postMessage("saveFailed", "*"));
    }
    function receive(e: MessageEvent) {
      if (!frame.current || e.source !== frame.current.contentWindow || e.data?.kind !== "codeProgress") return;
      const json = e.data.json;
      if (typeof json !== "string" || json.length > 100000) return;
      try {
        if (JSON.parse(json)?.id !== id) return;
      } catch {
        return;
      }
      pending = json;
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, 300);
    }
    window.addEventListener("message", receive);
    window.addEventListener("pagehide", flush);
    return () => {
      disposed = true;
      window.removeEventListener("message", receive);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [practice, courseId, notebookId]);

  if (!html) return <p>Opening code practice…</p>;
  if (html === "error") return <p role="alert">Couldn’t open the practice files. Close and try again.</p>;
  return (
    <iframe
      ref={frame}
      title={practice.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="h-[calc(100%-3rem)] w-full border-0"
      srcDoc={html}
    />
  );
}
