#!/usr/bin/env node

/**
 * Generate audio files from a CSV using Azure Speech TTS.
 *
 * Usage example:
 *   node generateAudio.js \
 *     --csv Urdu.csv \
 *     --textColumn "Urdu Devangari Translation" \
 *     --nameColumn English \
 *     --output output
 *     [--fallbackColumn "Urdu transliteration"]
 *     [--delay 1000]
 *
 * Environment overrides:
 *   AZURE_TTS_KEY     Azure Speech resource key
 *   AZURE_TTS_REGION  Azure Speech region (e.g. uksouth)
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const { t: transliterate } = require('@indic-transliteration/sanscript');

const fetch = globalThis.fetch || ((...args) => import('node-fetch').then(({ default: fn }) => fn(...args)));

const DEFAULT_VOICE = 'ur-PK-AsadNeural';
const DEFAULT_AUDIO_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const DEFAULT_FALLBACK_COLUMN = 'Urdu transliteration';
const DEFAULT_DELAY_MS = 0;

const args = parseArgs(process.argv.slice(2));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const csvPath = path.resolve(args.csv || 'Urdu.csv');
  const textColumn = args.textColumn || 'Urdu Devangari Translation';
  const nameColumn = args.nameColumn || 'English';
  const outputDir = path.resolve(args.output || 'output');
  const voice = args.voice || DEFAULT_VOICE;
  const audioFormat = args.format || DEFAULT_AUDIO_FORMAT;
  const fallbackColumn = args.fallbackColumn || DEFAULT_FALLBACK_COLUMN;
  const delayMs = parseInt(args.delay || DEFAULT_DELAY_MS, 10);

  const speechKey = process.env.AZURE_TTS_KEY || args.key || '.....';
  const speechRegion = process.env.AZURE_TTS_REGION || args.region || 'uksouth';

  ensure(speechKey, 'Missing Azure Speech key. Set AZURE_TTS_KEY env variable or pass --key.');
  ensure(speechRegion, 'Missing Azure Speech region. Set AZURE_TTS_REGION env variable or pass --region.');

  const csvContent = await fsp.readFile(csvPath, 'utf8').catch((err) => {
    throw new Error(`Unable to read CSV file at ${csvPath}: ${err.message}`);
  });

  const records = parseCsv(csvContent);
  ensure(records.length > 0, `No rows found in ${csvPath}.`);

  const header = records[0].map((h) => h.trim());
  ensure(header.includes(textColumn), `Column "${textColumn}" not found in CSV header.`);
  ensure(header.includes(nameColumn), `Column "${nameColumn}" not found in CSV header.`);
  if (fallbackColumn && !header.includes(fallbackColumn)) {
    console.warn(`⚠︎ Fallback column "${fallbackColumn}" not found. Falling back disabled.`);
  }

  const rows = records.slice(1)
    .map((row) => mapRowToObject(header, row))
    .filter((row) => Object.values(row).some((value) => value && value.trim().length > 0));

  ensure(rows.length > 0, 'CSV rows are empty after parsing.');

  await fsp.mkdir(outputDir, { recursive: true });

  if (delayMs > 0) {
    console.log(`Rate limiting enabled: ${delayMs}ms delay between requests`);
  }

  const usedNames = new Map();
  let processed = 0;
  const issues = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const text = (row[textColumn] || '').trim();
    const nameValue = (row[nameColumn] || '').trim();
    const fallbackText = fallbackColumn && fallbackColumn !== textColumn
      ? (row[fallbackColumn] || '').trim()
      : '';

    if (!text) {
      const warnMsg = `Skipping row ${i + 1}: "${textColumn}" column is empty.`;
      console.warn(warnMsg);
      issues.push({ row: i + 1, fileName: null, reason: warnMsg });
      continue;
    }

    const baseName = createSlug(nameValue) || `row-${i + 1}`;
    const fileName = reserveFileName(baseName, usedNames);
    const outputPath = path.join(outputDir, `${fileName}.mp3`);

    try {
      const { buffer: audioBuffer, note } = await synthesizeWithFallback({
        text,
        fallbackText,
        voice,
        region: speechRegion,
        key: speechKey,
        audioFormat,
        label: fileName,
        textColumn,
        fallbackColumn,
        rowNumber: i + 1,
      });
      await fsp.writeFile(outputPath, audioBuffer);
      processed += 1;
      if (note) {
        console.log(`✔︎ Saved ${outputPath} (${note})`);
      } else {
        console.log(`✔︎ Saved ${outputPath}`);
      }

      // Rate limiting: wait before next request
      if (delayMs > 0 && i < rows.length - 1) {
        await sleep(delayMs);
      }
    } catch (error) {
      console.error(`✖ Failed row ${i + 1} (${fileName}): ${error.message}`);
      issues.push({ row: i + 1, fileName, reason: error.message });

      // Rate limiting: wait before next request even on error
      if (delayMs > 0 && i < rows.length - 1) {
        await sleep(delayMs);
      }
    }
  }

  console.log(`Done. Generated ${processed} file(s) in ${outputDir}.`);
  if (issues.length > 0) {
    console.log('Issues encountered:');
    issues.forEach((issue) => {
      const target = issue.fileName ? `'${issue.fileName}.mp3'` : 'n/a';
      console.log(`  - Row ${issue.row}: ${target} => ${issue.reason}`);
    });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      parsed[key] = next;
      i += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function mapRowToObject(header, row) {
  const result = {};
  for (let i = 0; i < header.length; i += 1) {
    const key = header[i];
    const value = row[i] ?? '';
    result[key] = value.replace(/\r/g, '');
  }
  return result;
}

function parseCsv(content) {
  const rows = [];
  let row = [];
  let field = '';
  let insideQuotes = false;

  const cleanContent = content.replace(/^\uFEFF/, '');

  for (let i = 0; i < cleanContent.length; i += 1) {
    const char = cleanContent[i];

    if (char === '"') {
      if (insideQuotes && cleanContent[i + 1] === '"') {
        field += '"';
        i += 1;
      } else {
        insideQuotes = !insideQuotes;
      }
    } else if (char === ',' && !insideQuotes) {
      row.push(field);
      field = '';
    } else if ((char === '\n' || char === '\r') && !insideQuotes) {
      if (char === '\r' && cleanContent[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      if (!row.every((cell) => cell.trim() === '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += char;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (!row.every((cell) => cell.trim() === '')) {
      rows.push(row);
    }
  }

  return rows;
}

function createSlug(value) {
  if (!value) {
    return '';
  }
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function reserveFileName(baseName, usedNames) {
  const count = usedNames.get(baseName) || 0;
  usedNames.set(baseName, count + 1);
  if (count === 0) {
    return baseName;
  }
  return `${baseName}-${count + 1}`;
}

async function synthesizeSpeech({ text, voice, region, key, audioFormat }) {
  const endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
  const ssml = buildSsml(text, voice);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Ocp-Apim-Subscription-Region': region,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': audioFormat,
      'User-Agent': 'create-audio-files-script',
    },
    body: ssml,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Azure TTS request failed (${response.status}): ${errText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function synthesizeWithFallback({
  text,
  fallbackText,
  voice,
  region,
  key,
  audioFormat,
  label,
  textColumn,
  fallbackColumn,
  rowNumber,
}) {
  const attempts = [];
  if (text) {
    attempts.push({ kind: 'primary', column: textColumn, value: text });
  }
  if (fallbackText && fallbackText !== text) {
    const columnName = fallbackColumn || 'fallback';
    attempts.push({ kind: 'fallback', column: columnName, value: fallbackText });
  }

  let lastError = null;
  for (const attempt of attempts) {
    try {
      const converted = prepareTextForVoice(attempt.value, voice);
      const usedConverter = converted !== attempt.value;
      const buffer = await synthesizeSpeech({
        text: converted,
        voice,
        region,
        key,
        audioFormat,
      });
      if (!buffer || buffer.length === 0) {
        throw new Error(`Azure returned empty audio for ${attempt.column}`);
      }
      const noteParts = [];
      if (attempt.kind === 'fallback') {
        noteParts.push(`used fallback column "${attempt.column}"`);
      }
      if (usedConverter) {
        noteParts.push('converted script for voice');
      }
      const note = noteParts.join('; ');
      if (attempt.kind === 'fallback') {
        return {
          buffer,
          note,
        };
      }
      return { buffer, note };
    } catch (error) {
      lastError = error;
      console.warn(`⚠︎ Row ${rowNumber} (${label}) ${attempt.kind} attempt failed: ${error.message}`);
    }
  }

  throw lastError || new Error('Azure TTS synthesis failed without additional details.');
}

function buildSsml(text, voice) {
  const escaped = escapeXml(text);
  const language = voice.split('-').slice(0, 2).join('-');
  return [
    "<speak version='1.0' xml:lang='", language, "'>",
    "<voice xml:lang='", language, "' xml:gender='Male' name='", voice, "'>",
    escaped,
    '</voice>',
    '</speak>',
  ].join('');
}

function escapeXml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function prepareTextForVoice(text, voice) {
  if (!text) {
    return text;
  }
  if (voice && voice.toLowerCase().startsWith('ur-') && /[\u0900-\u097F]/.test(text)) {
    try {
      return transliterate(text, 'devanagari', 'urdu');
    } catch (error) {
      console.warn(`⚠︎ Transliteration failed, using original text: ${error.message}`);
    }
  }
  return text;
}
