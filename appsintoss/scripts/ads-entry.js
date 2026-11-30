// 앱인토스 광고 SDK 를 번들러 없는 index.html 에서 쓰기 위한 진입점.
// prepare.mjs 가 esbuild 로 dist/toss-ads.js 로 묶고 <script src> 로 넣어요.
import { TossAds, Device } from "@apps-in-toss/web-framework";
window.TossAds = TossAds;
// 바깥 링크(카카오톡 오픈채팅 등)를 기기 브라우저 · 앱에서 열 때 index.html 의 openExt() 가 써요.
window.TossDevice = Device;
