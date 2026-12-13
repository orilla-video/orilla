import { parseArgs } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  writeFile,
  rename,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const { values, tokens } = parseArgs({
  tokens: true,
  options: {
    launcher: { type: "boolean" },
    name: { type: "string", default: "orilla" },
    origin: { type: "string" },
    "s3-origin": { type: "string" },
    email: { type: "string", default: "admin@orilla.local" },
    "app-port": { type: "string", default: "18080" },
    "s3-port": { type: "string", default: "18338" },
  },
});
const provided = new Set<string>(
  tokens.filter((t) => t.kind === "option").map((t) => t.name),
);
function port(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535)
    throw new Error("Use unprivileged ports between 1024 and 65535.");
  return Number(value);
}
function origin(value: string) {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error(
      "Use HTTP(S) public origins without credentials, path, query or fragment.",
    );
  }
}
async function main() {
  const name = values.name!;
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
    throw new Error(
      "Deployment name must be lowercase letters, numbers and hyphens, up to 40 characters.",
    );
  const appPort = port(values["app-port"]!),
    s3Port = port(values["s3-port"]!);
  if (appPort === s3Port)
    throw new Error("Application and S3 ports must differ.");
  const appOrigin = origin(values.origin ?? `http://127.0.0.1:${appPort}`);
  const s3Origin = origin(values["s3-origin"] ?? `http://127.0.0.1:${s3Port}`);
  if (appOrigin === s3Origin)
    throw new Error("Application and S3 require separate origins.");
  const email = values.email!.toLowerCase();
  if (
    !/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) ||
    email.length > 254
  )
    throw new Error("Invalid administrator email.");
  const root = resolve(".local/deployments"),
    dir = join(root, name);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const meta = {
    version: 1,
    name,
    origin: appOrigin,
    s3Origin,
    email,
    appPort,
    s3Port,
  };
  const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    try {
      if (
        !existing.isDirectory() ||
        existing.isSymbolicLink() ||
        existing.mode & 0o077
      )
        throw new Error(
          "Existing deployment directory must be private and not a symlink.",
        );
      const stored = JSON.parse(
        await readFile(join(dir, "deployment.json"), "utf8"),
      );
      const keys = {
        origin: "origin",
        "s3-origin": "s3Origin",
        email: "email",
        "app-port": "appPort",
        "s3-port": "s3Port",
      } as const;
      if (
        stored.version !== 1 ||
        stored.name !== name ||
        Object.entries(keys).some(
          ([flag, key]) => provided.has(flag) && stored[key] !== meta[key],
        )
      )
        throw new Error(
          "Deployment configuration already exists with different settings; secrets were preserved.",
        );
      for (const file of [
        "compose.env",
        "s3.json",
        "credentials.json",
        "deployment.json",
      ]) {
        const info = await lstat(join(dir, file));
        if (!info.isFile() || info.isSymbolicLink() || info.mode & 0o077)
          throw new Error(
            "Existing deployment files must be private regular files.",
          );
      }
      console.log(`Existing configuration preserved at ${dir}/compose.env`);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error(
          "Existing deployment configuration is incomplete; files were preserved. Restore the original configuration before continuing.",
        );
      throw error;
    }
  }
  const temporary = await mkdtemp(join(root, "." + name + "-"));
  try {
    const password = randomBytes(32).toString("base64url"),
      apiKey = "vp_" + randomBytes(32).toString("base64url");
    const tokenId = randomUUID(),
      tokenSecret = randomBytes(32).toString("base64url"),
      environmentId = randomUUID();
    const accessKey = randomBytes(12).toString("hex"),
      secretKey = randomBytes(32).toString("hex");
    const env = {
      DEPLOYMENT_NAME: name,
      DEPLOYMENT_SECRETS_DIR: values.launcher
        ? "./.local/orilla"
        : `./.local/deployments/${name}`,
      APP_PORT: String(appPort),
      S3_PORT: String(s3Port),
      PUBLIC_URL: appOrigin,
      S3_PUBLIC_ENDPOINT: s3Origin,
      POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
      S3_ACCESS_KEY: accessKey,
      S3_SECRET_KEY: secretKey,
      SIGNING_SECRET: randomBytes(32).toString("hex"),
      ...(values.launcher
        ? {
            MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
            NOTIFICATION_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
          }
        : {}),
      BOOTSTRAP_EMAIL: email,
      BOOTSTRAP_PASSWORD: password,
      BOOTSTRAP_ENVIRONMENT_ID: environmentId,
      BOOTSTRAP_TOKEN_ID: tokenId,
      BOOTSTRAP_TOKEN_SECRET: tokenSecret,
      BOOTSTRAP_API_KEY: apiKey,
    };
    const contents = {
      "compose.env":
        Object.entries(env)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n") + "\n",
      "s3.json":
        JSON.stringify(
          {
            identities: [
              {
                name: "orilla-service",
                credentials: [{ accessKey, secretKey }],
                actions: ["Admin", "Read", "Write", "List", "Tagging"],
              },
            ],
          },
          null,
          2,
        ) + "\n",
      "credentials.json":
        JSON.stringify(
          { email, password, apiKey, tokenId, tokenSecret, environmentId },
          null,
          2,
        ) + "\n",
      "deployment.json": JSON.stringify(meta, null, 2) + "\n",
    };
    for (const [file, content] of Object.entries(contents))
      await writeFile(join(temporary, file), content, {
        mode: 0o600,
        flag: "wx",
      });
    await rename(temporary, dir);
    console.log(
      `Private configuration: ${dir}/compose.env\nInitial credentials: ${dir}/credentials.json\nNo credential values were printed.`,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
try {
  await main();
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Deployment setup failed.",
  );
  process.exitCode = 1;
}
