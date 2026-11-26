import fs from "node:fs";
import { Config } from "@remotion/cli/config";

Config.setVideoImageFormat("jpeg");
Config.setOverwriteOutput(true);
Config.setCodec("h264");

const DEFAULT_CHROME_PATH = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE || DEFAULT_CHROME_PATH;
if (fs.existsSync(browserExecutable)) {
  Config.setBrowserExecutable(browserExecutable);
}


