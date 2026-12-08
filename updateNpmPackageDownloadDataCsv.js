import npm from "npm-stats-api";
import fs from "fs";
import { color } from "./tools/color.js";

const DEFAULT_DELAY_MS = 200;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_RETRY_DELAY_MS = 500;
const DAYS_TO_WAIT = 5;
const REDOWNLOAD_WINDOW_DAYS = 30;

let isShuttingDown = false;
let latestCsvData = null;
let latestOutputFile = null;
let latestFailedDownloads = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const saveCsvData = (filePath, rows) => {
    if (!filePath || !Array.isArray(rows)) {
        return;
    }
    const sorted = [...rows].sort((a, b) => new Date(a.date) - new Date(b.date));
    const csvContent = `date, downloads\n${sorted
        .map((row) => `${row.date}, ${row.downloads}`)
        .join("\n")}`;
    fs.writeFileSync(filePath, csvContent);
};

process.on("SIGINT", () => {
    if (isShuttingDown) {
        return;
    }
    isShuttingDown = true;
    color.log("brightYellow", "\nInterrompido pelo usuário. Salvando dados parciais...\n");
    saveCsvData(latestOutputFile, latestCsvData);
    color.log("red", "\tTotal failed downloads: ");
    color.log("green", `\t${formatNumber(latestFailedDownloads, true)}\n`);
    process.exit(130);
});

const parseCliArgs = (argv) => {
    const rawArgs = argv.slice(2);
    const consumedIndices = new Set();
    let intervalRaw = undefined;
    let refresh = false;
    let logRetry = false;

    for (let i = 0; i < rawArgs.length; i += 1) {
        const arg = rawArgs[i];
        if (arg === "--refresh") {
            refresh = true;
            consumedIndices.add(i);
        } else if (arg === "--log-retry") {
            logRetry = true;
            consumedIndices.add(i);
        } else if (arg === "--interval" && rawArgs[i + 1] !== undefined) {
            intervalRaw = rawArgs[i + 1];
            consumedIndices.add(i);
            consumedIndices.add(i + 1);
            i += 1;
        } else if (arg.startsWith("--interval=")) {
            intervalRaw = arg.slice("--interval=".length);
            consumedIndices.add(i);
        }
    }

    const positional = rawArgs.filter((_, index) => !consumedIndices.has(index));
    const [packageName, start, end, outputOrUpdateFile] = positional;

    return {
        packageName,
        start,
        end,
        outputOrUpdateFile,
        delayMs: parseDurationToMs(intervalRaw),
        refresh,
        logRetry
    };
};

const parseDurationToMs = (raw) => {
    if (raw === undefined || raw === null) {
        return DEFAULT_DELAY_MS;
    }
    const normalized = String(raw).trim().toLowerCase();
    const match = normalized.match(/^(\d+(?:\.\d+)?)(ms|s)?$/);
    if (!match) {
        return DEFAULT_DELAY_MS;
    }
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount < 0) {
        return DEFAULT_DELAY_MS;
    }
    const unit = match[2] || "ms";
    return Math.round(unit === "s" ? amount * 1000 : amount);
};

const isRetryableError = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("1015") || message.includes("is not valid JSON");
};

const fetchWithRetry = async (
    logRetry,
    fn,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
) => {
    let attempt = 0;

    while (true) {
        try {
            return await fn();
        } catch (error) {
            attempt += 1;
            if (!isRetryableError(error) || attempt > maxRetries) {
                throw error;
            }
            const backoffMs = retryDelayMs * attempt;
            logRetry && color.log(
                "yellow",
                `Retry ${attempt}/${maxRetries} after ${backoffMs}ms\n`
            );
            await sleep(backoffMs);
        }
    }
};

const main = async () => {
    const { packageName, start, end, outputOrUpdateFile, delayMs, refresh, logRetry } = parseCliArgs(
        process.argv
    );

    let dates = [];
    try {
        dates = getDateInterval(start, end);
    } catch {
        return;
    }

    await fetchNpmPkgDownloadDataOfIntervalToCsv(
        dates,
        packageName,
        outputOrUpdateFile,
        delayMs,
        refresh,
        logRetry
    );
};

const getDateInterval = (startDate, endDate) => {
    const dates = [];
    let current = new Date();
    let end = new Date();

    try {
        current = new Date(startDate);
        end = new Date(endDate);
    } catch {
        console.error("ERROR: start and end dates must be in format YYYY-MM-DD.");
    }

    if (current > end) {
        [current, end] = [end, current];
    }

    const waitTime = new Date();
    waitTime.setDate(waitTime.getDate() - DAYS_TO_WAIT);

    if (end > waitTime) {
        end = waitTime;
        color.log("default", `--> End date changed to ${DAYS_TO_WAIT} days ago `);
        console.log("to avoid data loss!\n");
    }

    while (current <= end) {
        dates.push(new Date(current));
        current.setDate(current.getDate() + 1);
    }

    return dates;
};

const fetchNpmPkgDownloadDataOfIntervalToCsv = async (
    dates,
    packageName,
    outputOrUpdateFile,
    delayMs = DEFAULT_DELAY_MS,
    refresh = false,
    logRetry = false,
) => {
    let existingCsvData = [];
    let failedDownloads = 0;
    latestFailedDownloads = 0;

    if (fs.existsSync(outputOrUpdateFile)) {
        const existingCsvContent = fs.readFileSync(outputOrUpdateFile, "utf8");
        existingCsvData = parseCsv(existingCsvContent);
    }

    const blockedRecentDates = new Set(
        getDatesForLastNDays(DAYS_TO_WAIT).map((date) => getYMDFromDate(date))
    );
    const reDownloadPeriod = new Set(
        getDatesForLastNDays(REDOWNLOAD_WINDOW_DAYS).map((date) => getYMDFromDate(date))
    );

    if (refresh) {
        const targetDates = new Set(dates.map((date) => getYMDFromDate(date)));
        existingCsvData = existingCsvData.filter((row) => !targetDates.has(row.date));
    } else {
        existingCsvData = existingCsvData.filter((row) => !reDownloadPeriod.has(row.date));
    }

    latestOutputFile = outputOrUpdateFile;
    latestCsvData = existingCsvData;

    for (const d of dates) {
        if (isShuttingDown) {
            break;
        }
        const date = getYMDFromDate(d);
        if (blockedRecentDates.has(date)) {
            continue;
        }
        if (!existingCsvData.some((row) => row.date === date)) {
            try {
                const packageDataOfADay = await fetchWithRetry(logRetry, () =>
                    npmStats(packageName, date, date)
                );
                existingCsvData.push({
                    date: date,
                    downloads: packageDataOfADay.body.downloads
                });
                color.log("dim", "Downloads in ");
                color.log("default", date);
                color.log("dim", ": ");
                color.log(
                    "brightYellow",
                    `${formatNumber(packageDataOfADay.body.downloads, true)}\n`
                );
            } catch (error) {
                failedDownloads += 1;
                latestFailedDownloads = failedDownloads;
                console.error(error);
            }
            if (delayMs > 0 && !isShuttingDown) {
                await sleep(delayMs);
            }
        }
    }

    existingCsvData.sort((a, b) => new Date(a.date) - new Date(b.date));

    const totalDownloads = existingCsvData.reduce(
        (total, e) => total + parseInt(e.downloads),
        0
    );

    color.log("default", "\nPackage ");
    color.log("brightCyan", `${packageName}\n`);
    color.log("default", "\tTotal downloads: ");
    color.log("brightGreen", `\t\t${formatNumber(totalDownloads, true)}\n`);
    color.log("red", "\tTotal failed downloads: ");
    color.log("default", `\t${formatNumber(failedDownloads, true)}\n`);
    color.log("dim", "\t(from ");
    color.log("cyan", getYMDFromDate(dates.at(0)));
    color.log("dim", " to ");
    color.log("cyan", getYMDFromDate(dates.at(-1)));
    color.log("dim", ")\n");

    saveCsvData(outputOrUpdateFile, existingCsvData);
};

const getDatesForLastNDays = (n) => {
    const dates = [];
    const today = new Date();
    for (let i = n - 1; i >= 0; i--) {
        const day = new Date(today);
        day.setDate(today.getDate() - i);
        dates.push(day);
    }
    return dates;
};

const getYMDFromDate = (date) => {
    return date.toISOString().substring(0, 10);
};

const parseCsv = (csvContent) => {
    const lines = csvContent.trim().split("\n");
    const headers = lines.shift().split(",");

    return lines.map((line) => {
        const values = line.split(",");
        return headers.reduce((obj, header, index) => {
            obj[header.trim()] = values[index].trim();
            return obj;
        }, {});
    });
};

const npmStats = async (packageName, start, end) => {
    return await npm.stat(packageName, start, end);
};

function formatNumber(number, useComma = false) {
    const locale = useComma ? "en-US" : "de-DE";
    return new Intl.NumberFormat(locale).format(number);
}

main();