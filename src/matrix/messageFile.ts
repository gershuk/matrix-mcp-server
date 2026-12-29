import fs from "fs/promises";
import path from "path";
import { ProcessedMessage } from "./messageProcessor.js";
import { getMediaDownloadDir } from "./media.js";

/**
 * Result of saving requested messages to a file on disk
 */
export interface SavedMessagesFile {
  path: string;
  count: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
}

function sanitizeName(name: string): string {
  const cleaned = name
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 120);
  return cleaned || "messages";
}

/**
 * Saves processed messages as JSON into <root>/YYYY-MM-DD/ (the same folder
 * media downloads go to) and returns the absolute path of the saved file.
 */
export async function saveMessagesToDisk(
  messages: ProcessedMessage[],
  label: string,
  date: Date = new Date()
): Promise<SavedMessagesFile> {
  const directory = getMediaDownloadDir(date);
  await fs.mkdir(directory, { recursive: true });

  const stamp = date.toISOString().replace(/[:.]/g, "-");
  const baseName = `messages-${sanitizeName(label)}-${stamp}`;
  const extension = ".json";

  let filePath = path.join(directory, `${baseName}${extension}`);
  let attempt = 1;
  for (;;) {
    try {
      await fs.access(filePath);
      filePath = path.join(directory, `${baseName}-${attempt}${extension}`);
      attempt++;
    } catch {
      break;
    }
  }

  await fs.writeFile(filePath, JSON.stringify(messages, null, 2), "utf8");

  return {
    path: filePath,
    count: messages.length,
    firstTimestamp: messages[0]?.timestamp,
    lastTimestamp: messages[messages.length - 1]?.timestamp,
  };
}
