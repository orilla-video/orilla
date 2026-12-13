import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkInstalledLicense, consumerPackages } from "./package-consumer.js";
const run = promisify(execFile),
  dir = await mkdtemp(join(tmpdir(), "orilla-sdk-consumer-"));
try {
  const { archives, pack } = await consumerPackages(dir, ["saxes"]);
  const archive = process.argv[2]
    ? resolve(process.argv[2])
    : await pack(resolve("packages/sdk"));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--package-lock=false",
      "--no-audit",
      "--no-fund",
      archive,
      ...archives,
    ],
    { cwd: dir },
  );
  await checkInstalledLicense(dir, "sdk");
  await writeFile(
    join(dir, "consumer.ts"),
    `import {Orilla,signPlaybackToken,type CreateAsset,type InputInfo,type StaticRendition,type LegacyStaticRenditions,type PlaybackRestriction,type AudioInput,type Track} from '@orilla-video/sdk';
import {uploadFile} from '@orilla-video/sdk/upload';
import {unwrapWebhook,verifyWebhookSignature,type WebhookEvent} from '@orilla-video/sdk/webhooks';
const client=new Orilla({baseURL:'https://video.example.com/api',tokenId:'id',tokenSecret:'secret'});
const usageCSV=async()=>{const csv:string=await client.usage.exportCSV({timeframe:['7:days'],schema:'v3',assetId:'00000000-0000-0000-0000-000000000001'},{timeoutMs:5000});return csv;};void usageCSV;
const auxiliaryUsage=async()=>{const result=await client.usage.retrieve();const bytes:string|undefined=result.data.auxiliary_ingest?.accepted_bytes;const ms:string|null|undefined=result.data.assets[0]?.auxiliary_ingest?.known_audio_duration_ms;return {bytes,ms};};void auxiliaryUsage;
const captionFileInput={filename:'es.vtt',sizeBytes:100,contentType:'text/vtt',fingerprint:'a'.repeat(64),text_type:'subtitles' as const,language_code:'es'};
const textUpload=async()=>{const session=await client.trackUploads.createText('asset',captionFileInput,{idempotencyKey:'00000000-0000-0000-0000-000000000001'});const track:string=session.trackId;const complete=await client.trackUploads.complete(session.uploadId);const status:'completed'=complete.status;return {track,status};};void textUpload;
const automaticText=async()=>{const metadata={filename:'es.vtt',contentType:'text/vtt',text_type:'subtitles' as const,language_code:'es'};const result=await client.trackUploads.uploadText('asset',new Blob(['WEBVTT']),metadata,{idempotencyKey:'00000000-0000-0000-0000-000000000001',onSession:async s=>{await Promise.resolve();const id:string=s.uploadId;void id;},onProgress:(bytes,total)=>{const ratio:number=bytes/total;void ratio;}});const status:'completed'=result.status;await client.trackUploads.resumeText('session',new Uint8Array([1]),{filename:'es.vtt'});return status;};void automaticText;
// @ts-expect-error automatic reservation requires explicit idempotency identity
client.trackUploads.uploadText('asset',new Blob(['WEBVTT']),{filename:'es.vtt',contentType:'text/vtt',text_type:'subtitles',language_code:'es'},{});
// @ts-expect-error resume must verify original filename
client.trackUploads.resumeText('session',new Blob(['WEBVTT']),{});
// @ts-expect-error automatic chapter files cannot carry closed captions
client.trackUploads.uploadText('asset',new Uint8Array([1]),{filename:'es.vtt',contentType:'text/vtt',text_type:'chapters',language_code:'es',closed_captions:false},{idempotencyKey:'id'});
// @ts-expect-error reservation requires explicit idempotency identity
client.trackUploads.createText('asset',captionFileInput);
// @ts-expect-error chapter files cannot carry closed captions even false
client.trackUploads.createText('asset',{...captionFileInput,text_type:'chapters',closed_captions:false},{idempotencyKey:'id'});
client.media.hlsURL('video',undefined,{assetStartTime:6.2,assetEndTime:11.9,maxResolution:'720p'});
client.media.storyboardURL('video',undefined,{assetStartTime:6.2,assetEndTime:11.9});
signPlaybackToken('video',{id:'key',private_key:'key'},{audience:'s',playbackModifiers:{assetStartTime:6.2,assetEndTime:11.9}});
// @ts-expect-error clip bounds must be seconds as numbers
client.media.hlsURL('video',undefined,{assetStartTime:'6.2'});
// @ts-expect-error storyboard clip options cannot select playback quality
client.media.storyboardURL('video',undefined,{maxResolution:'720p'});
const automaticAudio=async()=>{const metadata={filename:'es.wav',contentType:'audio/wav',language_code:'es'};const result=await client.trackUploads.uploadAudio('asset',new Blob(['audio']),metadata,{idempotencyKey:'00000000-0000-0000-0000-000000000001',onSession:async session=>{const id:string=session.uploadId;void id;}});const status:'completed'=result.status;await client.trackUploads.resumeAudio('session',new Uint8Array([1]),{filename:'es.wav'});await client.trackUploads.createAudio('asset',{...metadata,sizeBytes:1,fingerprint:'a'.repeat(64)},{idempotencyKey:'id'});return status;};void automaticAudio;
// @ts-expect-error audio reservation requires a durable idempotency key
client.trackUploads.uploadAudio('asset',new Blob(['audio']),{filename:'es.wav',contentType:'audio/wav',language_code:'es'},{});
// @ts-expect-error resume requires original filename
client.trackUploads.resumeAudio('session',new Blob(['audio']),{});
// @ts-expect-error audio metadata cannot contain subtitle settings
client.trackUploads.uploadAudio('asset',new Blob(['audio']),{filename:'es.wav',contentType:'audio/wav',language_code:'es',text_type:'subtitles'},{idempotencyKey:'id'});
const inputUsage=async()=>{const result=await client.usage.retrieve();const bytes:string|undefined=result.data.ingest?.accepted_bytes;const sources:number|undefined=result.data.ingest?.accepted_sources;return {bytes,sources};};void inputUsage;
// @ts-expect-error only explicit CSV v1/v2/v3 are supported
client.usage.exportCSV({schema:"v4"});
// @ts-expect-error CSV exports all matching videos, without pagination
client.usage.exportCSV({page:2});
const volumeInsights=async()=>{const volume=await client.data.metrics.insights('unique_viewers',{measurement:'count'});const share:number|null|undefined=volume.data[0]?.orilla.metric_share;const sums=await client.data.metrics.insights('playing_time',{measurement:'sum'});await client.data.views.list({aggregation:'view_start'});void share;void sums;};void volumeInsights;
// @ts-expect-error views insights count only
client.data.metrics.insights('views',{measurement:'avg'});
// @ts-expect-error quality insights do not accept sum
client.data.metrics.insights('video_startup_time',{measurement:'sum'});
const analytics=()=>client.data.metrics.overall('video_startup_time',{timeframe:['24:hours'],filters:['video_id:video'],measurement:'95th'});
const presence=()=>client.data.monitoring.breakdown('current-concurrent-viewers',{dimension:'video_id'});void analytics;void presence;
const exports=async()=>{const catalog=await client.data.exports.listVideoViews({timeoutMs:5000});const file=catalog.data[0]?.files[0];const schema:string=catalog.meta.schema.id;const generation:string|undefined=file?.generation;void schema;void generation;return file?.path;};void exports;
const alerting=async()=>{const rule=await client.data.alertRules.create({name:'Failures',metric:'playback-failure-percentage',threshold:.02});await client.data.alertRules.update(rule.id,{...rule.configuration,enabled:false,version:rule.version});const incidents=await client.data.incidents.list({status:'open'});const first=incidents.data[0];const state:string|undefined=first?.orilla.notifications[0]?.status;const count:number|undefined=first?.affected_views;void state;void count;const settings=await client.data.anomalies.retrieve();await client.data.anomalies.update({enabled:true,version:settings.version});};void alerting;
const annotations=async()=>{const note=await client.data.annotations.create({date:1792000000,note:'Deploy',request_id:'00000000-0000-0000-0000-000000000001'});const list=await client.data.annotations.list({timeframe:['24:hours'],limit:1});const range:number[]|undefined=list.timeframe;void range;await client.data.annotations.update(note.id,{date:1792000000,note:'Updated',version:note.orilla.version});await client.data.annotations.delete(note.id,note.orilla.version);};void annotations;
const engagement=async()=>{const heat=await client.data.engagement.videos.heatmap('video',{timeframe:['7:days']});const intensity:number|undefined=heat.data.heatmap[0];const reach:number|undefined=heat.orilla.retention[0];const duration:number|null=heat.orilla.duration_ms;const cold=await client.data.engagement.playbackIds.hotspots('playback',{timeframe:[1792000000,1792000060],order_direction:'asc',limit:1});const exclusiveEnd:number|undefined=cold.data.hotspots[0]?.end_ms;void intensity;void reach;void duration;void exclusiveEnd;};void engagement;
const subviews=async()=>{const resource=client.data.subviewMetrics;const overall=await resource.getOverallValues('playing_time','rendition',{filters:['video_id:video']});const ms:number=overall.data.metric_value;const page=await resource.listBreakdownValues('playing_time','rendition',{group_by:['video_source_height'],limit:1});const coverage:number=page.orilla.coverage.usable_views;for await(const item of page){const ratio:number|null=item.orilla.percentage;void ratio;}for await(const value of resource.listDimensionValues('playback_mode','player_playback_mode')){const selector:string=value.value;const display:string|null=value.orilla.display_value;void selector;void display;}const series=await resource.getBreakdownTimeseries('playing_time','playback_mode',{time_granularity:'day'});const watermark:string=series.meta.complete_through;const ranking:number|undefined=series.orilla.breakdown[0]?.metric_value;await resource.listComparisonValues('playing_time','rendition',{dimension:'video_id',values:['video','__empty__']});await resource.listDimensions('rendition');void ms;void coverage;void watermark;void ranking;};void subviews;
const notificationChannels=async()=>{const c=await client.data.notificationChannels.create({request_id:'00000000-0000-0000-0000-000000000001',name:'On call',type:'pagerduty',kind:'threshold',enabled:true,destination:'a'.repeat(32)});const list=await client.data.notificationChannels.list();const configured:boolean=list.capabilities.encryption_configured;await client.data.notificationChannels.update(c.id,{version:c.version,name:c.name,kind:'all',enabled:false});await client.data.notificationChannels.delete(c.id,c.version+1);void configured;};void notificationChannels;
// @ts-expect-error channel credentials never appear in list results
client.data.notificationChannels.list().then(r=>r.data[0].destination);
// @ts-expect-error provider type is immutable on update
client.data.notificationChannels.update('00000000-0000-0000-0000-000000000001',{version:1,name:'On call',kind:'all',enabled:true,type:'email'});
// @ts-expect-error subview metrics only support playing_time
client.data.subviewMetrics.getOverallValues('views','rendition');
// @ts-expect-error playback mode has no explicit quality grouping
client.data.subviewMetrics.listBreakdownValues('playing_time','playback_mode',{group_by:['video_source_height']});
// @ts-expect-error comparison requires selected dimension values
client.data.subviewMetrics.listComparisonValues('playing_time','rendition',{dimension:'video_id'});
// @ts-expect-error unsupported private geography is not a retained dimension
client.data.subviewMetrics.listDimensionValues('rendition','country');
// @ts-expect-error engagement heatmaps do not accept filters
client.data.engagement.videos.heatmap('video',{filters:['video_id:x']});
// @ts-expect-error heatmaps have no hotspot limit
client.data.engagement.assets.heatmap('00000000-0000-0000-0000-000000000001',{limit:1});
// @ts-expect-error only ascending or descending hotspot order is supported
client.data.engagement.videos.hotspots('video',{order_direction:'random'});
// @ts-expect-error date input is numeric Unix seconds, not a date-time string
client.data.annotations.create({date:'2026-10-15T00:00:00Z',note:'Deploy'});
// @ts-expect-error annotation PATCH requires note and date
client.data.annotations.update('00000000-0000-0000-0000-000000000001',{note:'Partial'});
// @ts-expect-error annotation list has no per-video filter
client.data.annotations.list({filters:['video_id:video']});
// @ts-expect-error updates require the configuration version
client.data.alertRules.update('00000000-0000-0000-0000-000000000001',{name:'x',metric:'current-concurrent-viewers',threshold:10});
// @ts-expect-error private negative impact sort is not implemented
client.data.incidents.list({order_by:'negative_impact'});
// @ts-expect-error daily exports do not accept per-video or timeframe filters
client.data.exports.listVideoViews({filters:['video_id:video']});
// @ts-expect-error private Mux score is not a supported owned metric
client.data.metrics.overall('viewer_experience_score');
// @ts-expect-error collection keys do not accept tenant IDs from the caller
client.data.collectionKeys.create({name:'Web',tenant_id:'other'});
const input:CreateAsset={inputs:[{url:'https://example.com/source.mp4'}],normalize_audio:true,test:true};

const create=()=>client.assets.create(input);const upload=()=>uploadFile('https://video.example.com/upload/cap',new Blob(['bytes']));
const signing=()=>signPlaybackToken('playback',{id:'key',private_key:'pem'});
const restrictedSigning=()=>signPlaybackToken('playback',{id:'key',private_key:'pem'},{playbackRestrictionId:'restriction'});
const limitedSigning=()=>signPlaybackToken('playback',{id:'key',private_key:'pem'},{playbackModifiers:{minResolution:'360p',maxResolution:'720p',renditionOrder:'desc'}});void limitedSigning;
client.media.hlsURL('playback',undefined,{maxResolution:'720p'});client.media.embedURL('playback',undefined,{renditionOrder:'desc'});
// @ts-expect-error unsupported playback resolution
client.media.hlsURL('playback',undefined,{maxResolution:'800p'});
const restriction:()=>Promise<PlaybackRestriction>=()=>client.playbackRestrictions.create({referrer:{allowed_domains:['*.example.com']}});void restriction;void restrictedSigning;
// @ts-expect-error at least one restriction policy is required
client.playbackRestrictions.create({});
// @ts-expect-error user-agent PUT replaces both flags
client.playbackRestrictions.updateUserAgent('restriction',{allow_no_user_agent:false});
// @ts-expect-error unsupported server option
client.assets.create({inputs:[{url:'https://example.com/video.mp4'}],video_quality:'premium'});
const branded=()=>client.assets.create({inputs:[{url:'https://example.com/source.mp4'},{url:'https://example.com/logo.png',overlay_settings:{width:'25%',opacity:'75%',horizontal_align:'right',vertical_margin:'-5px'}}]});void branded;
const brandedUpload=()=>client.uploads.create({cors_origin:'*',new_asset_settings:{inputs:[{},{url:'https://example.com/logo.jpg',overlay_settings:{height:'40px'}}]}});void brandedUpload;
// @ts-expect-error invalid overlay alignment
client.assets.create({inputs:[{url:'https://example.com/source.mp4'},{url:'https://example.com/logo.png',overlay_settings:{horizontal_align:'middle'}}]});
// @ts-expect-error overlay sizes use explicit units
client.assets.create({inputs:[{url:'https://example.com/source.mp4'},{url:'https://example.com/logo.png',overlay_settings:{width:25}}]});
const legacy:LegacyStaticRenditions={status:'ready',files:[{name:'capped-1080p.mp4',ext:'mp4',bitrate:1000000,filesize:'123'}]};const legacyUpdate=()=>client.assets.setMP4Support('asset','capped-1080p');void legacy;void legacyUpdate;
const skipped:StaticRendition={id:'rendition',resolution:'720p',name:'720p.mp4',ext:'mp4',type:'advanced',status:'skipped'};void skipped;
const textInput:InputInfo={settings:{},file:{container_format:'webvtt'}};const unknownInput:InputInfo={};
const patch=()=>client.assets.updateTrack('asset','track',{name:'Captions'});void patch;
const primary:CreateAsset={inputs:[{url:'https://example.com/source.mp4',language_code:'en',name:'English'}]};void primary;
const audio:AudioInput={type:'audio',url:'https://example.com/spanish.wav',language_code:'es',name:'Español'};
const addAudio:()=>Promise<Track>=()=>client.assets.createTrack('asset',audio);void addAudio;
const uploadWithLanguage=()=>client.uploads.create({cors_origin:'https://example.com',new_asset_settings:{inputs:[{language_code:'en',name:'English'}]}});void uploadWithLanguage;
// @ts-expect-error audio tracks cannot carry subtitle-specific fields
const invalidAudio:AudioInput={type:'audio',url:'https://example.com/a.wav',language_code:'es',text_type:'subtitles'};void invalidAudio;
const receive=async(raw:Uint8Array,signature:string):Promise<WebhookEvent>=>unwrapWebhook(raw,signature,['current-secret','previous-secret']);
const verify=()=>client.webhooks.verifySignature('raw','signature','endpoint-secret');void receive;void verify;void verifyWebhookSignature;
void create;void upload;void signing;
`,
  );
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        lib: ["ES2022", "DOM"],
        types: [],
      },
      include: ["consumer.ts"],
    }),
  );
  await run(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"),
    "-p",
    join(dir, "tsconfig.json"),
  ]);
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import {Orilla,WebhookVerificationError} from '@orilla-video/sdk';import {uploadFile} from '@orilla-video/sdk/upload';import {unwrapWebhook} from '@orilla-video/sdk/webhooks';import {createHmac} from 'node:crypto';const sdk=new Orilla({baseURL:'https://video.example.com/api',tokenId:'id',tokenSecret:'secret'});if(sdk.media.hlsURL('playback')!=='https://video.example.com/api/stream/playback.m3u8'||typeof uploadFile!=='function'||typeof sdk.trackUploads.uploadText!=='function'||typeof sdk.trackUploads.resumeText!=='function'||typeof sdk.trackUploads.uploadAudio!=='function'||typeof sdk.trackUploads.resumeAudio!=='function'||typeof sdk.trackUploads.createAudio!=='function')throw Error('SDK exports failed');const raw=JSON.stringify({id:'event',type:'video.asset.ready',created_at:'2020-01-01T00:00:00Z',object:{type:'asset',id:'asset'},environment:{id:'environment'},data:{}}),t=Math.floor(Date.now()/1000),sig='t='+t+',v1='+createHmac('sha256','endpoint-secret').update(t+'.'+raw).digest('hex');if((await unwrapWebhook(raw,sig,'endpoint-secret')).id!=='event')throw Error('Webhook export failed');try{await unwrapWebhook(raw+' ',sig,'endpoint-secret');throw Error('Accepted altered webhook');}catch(e){if(!(e instanceof WebhookVerificationError))throw e;}",
    ],
    { cwd: dir },
  );
  console.log(
    "SDK tarball installs offline; ESM exports and strict standalone TypeScript consumer pass.",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
