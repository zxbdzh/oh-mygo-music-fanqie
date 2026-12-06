import { createHash } from "node:crypto";
import {
  assembleHelios,
  assembleMedusa,
  keyHash,
  medusaSignKey,
  signGET,
  signPOST,
  sm3,
  xGorgon,
  xmxor,
} from "./index.js";

const query = "iid=7100000000000012&device_id=7100000000000011&ac=wifi&channel=update_64&aid=8662&app_name=novelread&version_code=71332&version_name=7.1.3.32&device_platform=android&os=android&ssmix=a&device_type=25053RT47C&device_brand=Redmi&language=zh&os_api=36&os_version=16&manifest_version_code=71332&resolution=1280*2772&dpi=520&update_version_code=71332&host_abi=arm64-v8a&dragon_device_type=phone&pv_player=71332&compliance_status=0&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0&ts=1700000000&_rticket=1700000000123";
const medusaWant = "A/FTZfcZDJ/XJo9e1tubFVc+Mn3NSAAB4RWCpV+GAdaPOPbQwn0PhjBQM141diJtmyl2T/a/e9l/Ua76GAD7lVE8iO8JVM+r9GQqz4WMG82NmcW/ekCvP4DJjlf1JJA/hmAEqCjVlwTOnncyVKltrET+VgsiLXNjIiiYYC68mY2TlAoueYJlX0nN8o7fk6HZ+6oGDv9RWXiMsG691qofqdqd2w5QM3xh62u/JorQba4j6RuSXO5hZGFld7jtZwsyeEBzSRqwfepE1kpos/70xf+pOSW7JwWi1y4iGxXYB+2D98AbwiSBUMnhsk7dpEFETYaA3UzmhImgsRbIsTz7MrqlXXXjH8N/ejexnTi4Wde8IrOVNYTFKBjMlzKNgHOXFS7fjkwbq8KIWMInETK+CuiYyPPnv/KwZ1S3ImbmH7/WTQ+mIMnv6LxKIlcm080eWvXYhS00Tqcb/ywQaQzDm1eBAxc1SgDLnzwzLAPLrmDI4rDLqaAWcL6yhsqXydzBShsdZOwreQE9pHzhm3Kaw1ZdV/FLHMqIKnuGoGOOAv19acvxPext43+ckznl5fV5pIj1txHIxcgg8/fQMx0xYM9ubLBnL3lZr+x7226u1kUngjM/IFDSCsVcs3QRzyjAGo+2SWLa8Sicyiq1QsQB5Xw0KWMNlA7lA8dRmxrs2ANytt9GeELT6TZqAWwwoCRbae6aXm+j2qgybmCrmffHBE3gZWgQ8pTjpWWRedesWrwwfioLmyWqRmZRl9TgaWiJpFQZwLFz9WnDhbk8/rFeQjtPH+/my02pcdEXl2Onwwg7/iS5nhWwmKn/k378VIdufE0rFeIAKs9npH8SwAuxaT0GEiWv0AZuXppB6clslZlunKcJHHZK2g/UtbSWEodVLcYPhnFt7cZe46GeFxdSUxNb26BpkjTtwLQGqVFFlFqGb5ijjxz6BVEBpXbZVpLW0+OKFDlfKj166UTiQdk4GfWp28mwvGYFiVqlBDGw//nfsP/4n8SN";

let failed = 0;
function eq(name, got, want) {
  if (got !== want) {
    failed++;
    console.error("FAIL " + name);
    console.error(" got " + got);
    console.error("want " + want);
  } else {
    console.log("PASS " + name);
  }
}

eq("sm3", sm3(Buffer.from("abc")).toString("hex"), "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0");
eq("xGorgon", xGorgon(query, Buffer.from('{"a":1}'), true, 1700000000, 0x1234), "84043412400154ed198c3230d5ff1364e71df6105a46126993c0");
eq("assembleHelios", assembleHelios(1700000000, 2028160147), "k0TjeHB0e6z7jKrzVEdc7AgJOvAJLAmCsz9hNH7m/p6kqBmX");
const kh = keyHash(medusaSignKey(), 2378451149);
eq("keyHash", kh.hash.toString("hex"), "1b35023431b99a949ab7b70fc50a30216076492a6229d102a7a33fa3a1104170");
eq("keyHash.seed", kh.seed.toString("hex"), "b0dff9ff");
eq("xmxor", xmxor(Buffer.from("0123456789abcdefghij"), kh.hash).toString("hex"), "5c69c37694106e8cbdb2e074619a1dda6c5a5a65");
eq("assembleMedusa", assembleMedusa(
  "https://api5-normal-sinfonlineb.fqnovel.com/x/v1?aid=8662&device_id=7100000000000011&ts=1700000000",
  Buffer.from('{"a":1}'),
  true,
  1700000000,
  "7100000000000011",
  "7.1.3.32",
  { EnvLaunch: 103, EnvPID: 11691, NowSecs: 1700000000, MessageRandom: 1273073252, Random: 2378451149, PackedRandom: 2253366658 },
), medusaWant);

const body = Buffer.from('{"series_id":"1"}');
const pairs = [["aid", "8662"]];
const ent = { NowSecs: 1700000000, GorgonRandom: 0x1234, HeliosRandom: 1, MessageRandom: 1, Random: 1, PackedRandom: 1, EnvLaunch: 100, EnvPID: 10001 };
const post = signPOST("/novel/player/video_detail/v1/", pairs, 1700000000123, "1", "7.3.9.32", body, ent);
const get = signGET(pairs, 1700000000123, "1", "7.3.9.32", ent);
const stub = createHash("md5").update(body).digest("hex").toUpperCase();
eq("signPOST.stub", post.headers["x-ss-stub"], stub);
eq("signPOST.gorgonDiffers", post.headers["x-gorgon"] !== get.headers["x-gorgon"] ? "diff" : "same", "diff");
eq("signGET.noStub", get.headers["x-ss-stub"] === undefined ? "absent" : "present", "absent");
eq("signGET.dtEmpty", get.headers["x-tt-dt"], "");

if (failed) {
  console.error(failed + " failed");
  process.exit(1);
}
console.log("ALL PASS");
