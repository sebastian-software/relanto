import { SourceTextModule } from "node:vm";

const page = new URL(process.argv[2]);
const imports = new Map();
const modules = new Map();

function sourceContext(url, importer) {
  return importer ? `${url} (importiert von ${importer})` : String(url);
}

async function fetchSource(url, importer) {
  const context = sourceContext(url, importer);
  let response;
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch (cause) {
    throw new Error(`${context}: HTTP-Anfrage fehlgeschlagen`, { cause });
  }
  if (response.status !== 200) {
    throw new Error(`${context}: HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (importer && !/^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i.test(contentType)) {
    throw new Error(`${context}: ungültiger JavaScript-MIME-Typ ${contentType || "(fehlt)"}`);
  }
  try {
    return await response.text();
  } catch (cause) {
    throw new Error(`${context}: Antwortinhalt konnte nicht gelesen werden`, { cause });
  }
}

function addModule(specifier, importer) {
  const mapped = imports.get(specifier);
  if (!mapped && !/^(?:\.{1,2}\/|\/|https?:\/\/)/.test(specifier)) {
    throw new Error(`${importer}: kein Import-Map-Eintrag für ${specifier}`);
  }
  const url = new URL(mapped ?? specifier, mapped ? page : importer);
  if (url.origin === page.origin && !modules.has(url.href)) {
    modules.set(url.href, importer);
  }
}

function addDependencies(source, url, importer) {
  let module;
  try {
    module = new SourceTextModule(source);
  } catch (cause) {
    throw new Error(`${sourceContext(url, importer)}: JavaScript konnte nicht geparst werden`, {
      cause,
    });
  }
  for (const { specifier } of module.moduleRequests) {
    addModule(specifier, url);
  }
  // Vite und Palamedes geben die dynamischen Chunk-URLs als String-Literale aus.
  for (const [, specifier] of source.matchAll(
    /\bimport\s*\(\s*["']((?:\.\.?\/|\/assets\/)[^"']+\.js)["']\s*\)/g,
  )) {
    addModule(specifier, url);
  }
}

const html = await fetchSource(page);
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script(?:[\t\n\f\r /][^>]*)?>/gi)];
for (const [, attributes, source] of scripts) {
  if (/\btype=["']importmap["']/i.test(attributes)) {
    for (const [specifier, url] of Object.entries(JSON.parse(source).imports ?? {})) {
      imports.set(specifier, url);
    }
  }
}

for (const [, attributes, source] of scripts) {
  if (/\btype=["']module["']/i.test(attributes)) {
    const src = attributes.match(/\bsrc=["']([^"']+)["']/i)?.[1];
    if (src) {
      addModule(src, page);
    } else {
      addDependencies(source, page);
    }
  }
}

if (modules.size === 0) {
  throw new Error(`${page}: keine lokalen JavaScript-Module gefunden`);
}

// Neue Abhängigkeiten werden beim Iterieren an die Map angehängt.
for (const [url, importer] of modules) {
  addDependencies(await fetchSource(url, importer), url, importer);
}
console.log(`Login-Importkette: ${modules.size} lokale JavaScript-Module geprüft.`);
