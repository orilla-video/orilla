import { it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
async function child(source: string, overrides: Record<string, string> = {}) {
  const env = { ...process.env };
  delete env.API_HOST;
  delete env.S3_PUBLIC_ENDPOINT;
  const { stdout } = await execute(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `try { ${source} } catch (error) { console.error(error.name + ': ' + error.message); process.exitCode = 1; }`,
    ],
    { cwd: process.cwd(), env: { ...env, ...overrides }, timeout: 15000 },
  );
  return JSON.parse(stdout.trim());
}

const listen = `
  const { config } = await import('./packages/core/infrastructure/config.ts');
  const { createServer, connect } = await import('node:net');
  const server = createServer(socket => socket.end('bound'));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen({host:config.host,port:0},resolve); });
  try {
    const address = server.address();
    const host = address.family === 'IPv6' ? '::1' : '127.0.0.1';
    const data = await new Promise((resolve,reject) => {
      let data = ''; const socket = connect({host,port:address.port});
      socket.on('data', value => data += value); socket.once('end', () => resolve(data)); socket.once('error',reject);
    });
    console.log(JSON.stringify({address:address.address,data}));
  } finally { await new Promise(resolve => server.close(resolve)); }
`;

it("binds loopback by default and the explicit container interface when configured", async () => {
  expect(await child(listen)).toEqual({ address: "127.0.0.1", data: "bound" });
  expect(await child(listen, { API_HOST: "0.0.0.0" })).toEqual({
    address: "0.0.0.0",
    data: "bound",
  });
  expect(await child(listen, { API_HOST: "::1" })).toEqual({
    address: "::1",
    data: "bound",
  });
});

it("rejects malformed bind hosts and credential-bearing or non-root public storage endpoints before startup", async () => {
  const validate = `const {requireConfig}=await import('./packages/core/infrastructure/config.ts');requireConfig();console.log('true');`;
  for (const API_HOST of ["", "https://localhost", "unresolved.invalid"]) {
    await expect(child(validate, { API_HOST })).rejects.toThrow(
      /Invalid API_HOST/,
    );
  }
  for (const S3_PUBLIC_ENDPOINT of [
    "",
    "ftp://localhost",
    "http://user:synthetic@localhost",
    "http://localhost/prefix",
    "http://localhost/?q=1",
    "http://localhost/#fragment",
  ]) {
    await expect(child(validate, { S3_PUBLIC_ENDPOINT })).rejects.toThrow(
      /Invalid S3_PUBLIC_ENDPOINT/,
    );
  }
});

const multipart = `
  const {config}=await import('./packages/core/infrastructure/config.ts');
  const {s3,s3Public}=await import('./packages/core/infrastructure/storage.ts');
  const {randomUUID}=await import('node:crypto');
  const {CreateMultipartUploadCommand,UploadPartCommand,ListPartsCommand,CompleteMultipartUploadCommand,GetObjectCommand,AbortMultipartUploadCommand,DeleteObjectCommand}=await import('@aws-sdk/client-s3');
  const {getSignedUrl}=await import('@aws-sdk/s3-request-presigner');
  const common={Bucket:config.bucket,Key:'deployment-runtime/'+randomUUID()+'.bin'};
  const created=await s3.send(new CreateMultipartUploadCommand(common));
  const upload={...common,UploadId:created.UploadId};
  try {
    const data=Buffer.from('portable-upload');
    const put=await getSignedUrl(s3Public,new UploadPartCommand({...upload,PartNumber:1,ContentLength:data.length}),{expiresIn:60,signableHeaders:new Set(['content-length'])});
    const response=await fetch(put,{method:'PUT',body:data});
    if(!response.ok)throw new Error('Public multipart PUT failed: '+response.status);
    const etag=response.headers.get('etag');
    const list=await fetch(await getSignedUrl(s3Public,new ListPartsCommand(upload),{expiresIn:60}));
    if(!list.ok || !(await list.text()).includes('<PartNumber>1</PartNumber>'))throw new Error('Public part listing failed');
    const complete=await fetch(await getSignedUrl(s3Public,new CompleteMultipartUploadCommand(upload),{expiresIn:60}),{method:'POST',headers:{'Content-Type':'application/xml'},body:'<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>'+etag+'</ETag></Part></CompleteMultipartUpload>'});
    if(!complete.ok || (await complete.text()).includes('<Error>'))throw new Error('Public completion failed');
    const result=await s3.send(new GetObjectCommand(common));
    console.log(JSON.stringify({publicOrigin:new URL(put).origin,internalOrigin:new URL(config.s3Endpoint).origin,content:await result.Body.transformToString()}));
  } finally {
    await s3.send(new AbortMultipartUploadCommand(upload)).catch(()=>{});
    await s3.send(new DeleteObjectCommand(common));
    s3.destroy();if(s3Public && s3Public!==s3)s3Public.destroy();
  }
`;

it("uploads, lists and completes real multipart through a public hostname while internal IO keeps its own endpoint", async () => {
  const value = await child(multipart, {
    S3_PUBLIC_ENDPOINT: "http://localhost:8338",
  });
  expect(value).toEqual({
    publicOrigin: "http://localhost:8338",
    internalOrigin: "http://127.0.0.1:8338",
    content: "portable-upload",
  });
});

it("retains the single-endpoint multipart workflow when no public endpoint is configured", async () => {
  const value = await child(multipart);
  expect(value.publicOrigin).toBe(value.internalOrigin);
  expect(value.content).toBe("portable-upload");
});
