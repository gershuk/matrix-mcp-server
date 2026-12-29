import fetch from "node-fetch";
import https from "https";

export interface PasswordLoginResult {
  accessToken: string;
  userId: string;
  deviceId: string;
}

const loginCache = new Map<string, PasswordLoginResult>();

export async function loginWithPassword(
  homeserverUrl: string,
  username: string,
  password: string
): Promise<PasswordLoginResult> {
  if (!homeserverUrl) {
    throw new Error("Homeserver URL is required for password login.");
  }
  if (!username || !password) {
    throw new Error("Username and password are required for password login.");
  }

  const cacheKey = `${homeserverUrl}|${username}`;
  const cached = loginCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const base = homeserverUrl.endsWith("/") ? homeserverUrl : `${homeserverUrl}/`;
  const loginUrl = new URL("_matrix/client/v3/login", base).toString();

  const resp = await fetch(loginUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: username },
      password,
      initial_device_display_name: "matrix-mcp-server",
    }),
    agent: new https.Agent({ rejectUnauthorized: false }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Matrix password login failed: ${resp.status} ${text}`);
  }

  const data: any = await resp.json();
  if (!data.access_token) {
    throw new Error("Access token not found in login response.");
  }

  const result: PasswordLoginResult = {
    accessToken: data.access_token,
    userId: data.user_id || "",
    deviceId: data.device_id || "",
  };

  loginCache.set(cacheKey, result);
  console.log(`Logged in to Matrix as ${result.userId || username}`);
  return result;
}

export function clearPasswordLoginCache(): void {
  loginCache.clear();
}
