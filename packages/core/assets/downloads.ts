import { SignJWT, jwtVerify } from "jose";
export type DownloadClaims = {
  assetId: string;
  tenantId: string;
  generation: number;
  renditionId: string;
  renditionGeneration: number;
};
export function createDownloadSigner(secret: string) {
  const key = new TextEncoder().encode(secret);
  return {
    async sign(claims: DownloadClaims) {
      const exp = Math.floor(Date.now() / 1000) + 900;
      return {
        token: await new SignJWT({ ...claims })
          .setProtectedHeader({ alg: "HS256" })
          .setAudience("download")
          .setIssuedAt()
          .setExpirationTime(exp)
          .sign(key),
        expiresAt: new Date(exp * 1000).toISOString(),
      };
    },
    async verify(token: string): Promise<DownloadClaims> {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ["HS256"],
        audience: "download",
        requiredClaims: ["exp"],
      });
      for (const k of ["assetId", "tenantId", "renditionId"])
        if (
          typeof payload[k] !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            payload[k] as string,
          )
        )
          throw new Error("Invalid download grant");
      for (const k of ["generation", "renditionGeneration"])
        if (!Number.isInteger(payload[k]) || Number(payload[k]) < 1)
          throw new Error("Invalid download grant");
      return payload as DownloadClaims;
    },
  };
}
