#!/usr/bin/env node

import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import process from "node:process";

const require = createRequire(import.meta.url);
const NodeHid = require("node-hid");

const FRAME_HEAD = 0xa5;
const FRAME_SIZE = 32;

const COMMAND = Object.freeze({
  HELLO: 0x00,
  GET_BATTERY_INFO: 0x01,
  GET_CELL_STATUS: 0x02,
  GET_HISTORY: 0x03,
  GET_BATTERY_ID: 0x04,
  DISCONNECT: 0x05,
  ENABLE_QI2: 0x06,
  GET_QI2_STATUS: 0x07,
  GET_CELL_TEMP_MODEL: 0x08,
  HEARTBEAT: 0x0a,

  HELLO_RESPONSE: 0x10,
  BATTERY_RESPONSE: 0x11,
  CELL_STATUS_RESPONSE: 0x12,
  HISTORY_RESPONSE: 0x13,
  BATTERY_ID_RESPONSE: 0x14,
  ENABLE_QI2_RESPONSE: 0x16,
  QI2_STATUS_RESPONSE: 0x17,
  CELL_TEMP_MODEL_RESPONSE: 0x18,
  ERROR_RESPONSE: 0xfe,
});

const MODELS = Object.freeze([
  { id: 1, name: "小米自带线充电宝 10000 67W", model: "PB1067MI", tempRange: "-20℃~60℃" },
  { id: 2, name: "小米自带线充电宝 10000 口袋版", model: "P15", tempRange: "-20℃~60℃" },
  { id: 3, name: "小米充电宝 自带线 快充版 20000 45W", model: "PB2045MI", tempRange: "-20℃~60℃" },
  { id: 4, name: "小米自带线充电宝 20000 22.5W", model: "PB2020", tempRange: "-20℃~60℃" },
  { id: 5, name: "小米自带线充电宝 20000 67W", model: "PB2067MI", tempRange: "-20℃~60℃" },
  { id: 6, name: "小米充电宝 Pro 25000 250W", model: "P25", tempRange: "-20℃~70℃" },
  { id: 7, name: "小米充电宝 伸缩线 10000 55W", model: "NPB1055R", tempRange: "-20℃~60℃" },
  { id: 8, name: "小米充电宝 三合一 10000 67W", model: "AC1067", tempRange: "-20℃~60℃" },
  { id: 9, name: "小米金沙江充电宝 超薄磁吸 10000 45W", model: "WPB1025S", tempRange: "-20℃~60℃", supportsQi2: true },
  { id: 10, name: "小米金沙江充电宝 超薄磁吸 5000 27W", model: "WPB0525S", tempRange: "-20℃~60℃" },
  { id: 11, name: "小米充电宝 磁吸支架 10000 7.5W 2026版", model: "WPB1007ZX", tempRange: "-20℃~60℃" },
  { id: 12, name: "小米充电宝 磁吸自带线 10000 45W", model: "WPB1025", tempRange: "-20℃~60℃", supportsQi2: true },
  { id: 13, name: "小米自带线充电宝 10000 口袋版 2026", model: "P15", tempRange: "-20℃~60℃" },
  { id: 14, name: "小米自带线充电宝 20000 22.5W 2026", model: "PB2020", tempRange: "-20℃~60℃" },
]);

const ASSEMBLY_FACTORIES = Object.freeze({
  ATLN: "宁德新能源科技有限公司",
  ATLD: "东莞新能源科技有限公司",
  BAKB: "郑州比克电池有限公司",
  BYDL: "上海比亚迪有限公司",
  LSDC: "天津力神电池股份有限公司",
  LSJY: "天津力神聚元新能源科技有限公司",
  LSSZ: "苏州力神新能源科技有限公司",
  SSTB: "三星（天津）电池有限公司",
  EVE1: "惠州亿纬锂能股份有限公司",
  LWN3: "浙江锂威能源科技有限公司",
  LWN2: "惠州锂威新能源科技有限公司",
  LWN1: "东莞锂威能源科技有限公司",
});

function crc8(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) : (crc << 1);
      crc &= 0xff;
    }
  }
  return crc;
}

function buildCommand(command, payload = []) {
  const body = Buffer.from([FRAME_HEAD, command, payload.length, ...payload]);
  const frame = Buffer.alloc(FRAME_SIZE);
  body.copy(frame);
  frame[body.length] = crc8(body);
  return frame;
}

function buildHello(now = new Date()) {
  const frame = Buffer.alloc(FRAME_SIZE);
  frame[0] = FRAME_HEAD;
  frame[1] = COMMAND.HELLO;
  frame[2] = 13;
  // Preserve the web implementation: Unix seconds shifted to UTC+8.
  frame.writeUInt32LE(Math.floor(now.getTime() / 1000) + 8 * 60 * 60, 3);
  frame.write("xiaomi-pb", 7, "ascii");
  frame[16] = crc8(frame.subarray(0, 16));
  return frame;
}

function parseFrame(input) {
  let data = Buffer.from(input);
  const headOffset = data.indexOf(FRAME_HEAD);
  if (headOffset < 0) throw new Error("HID report does not contain frame head 0xA5");
  data = data.subarray(headOffset);
  if (data.length < 4) throw new Error(`Frame is too short: ${data.length}`);

  const command = data[1];
  const length = data[2];
  const frameLength = 3 + length + 1;
  if (frameLength > data.length) {
    throw new Error(`Incomplete frame: need ${frameLength} bytes, got ${data.length}`);
  }

  const frame = data.subarray(0, frameLength);
  const expectedCrc = crc8(frame.subarray(0, frameLength - 1));
  const actualCrc = frame[frameLength - 1];
  if (expectedCrc !== actualCrc) {
    throw new Error(
      `CRC mismatch for 0x${hexByte(command)}: expected 0x${hexByte(expectedCrc)}, got 0x${hexByte(actualCrc)}`,
    );
  }

  return {
    command,
    payload: frame.subarray(3, 3 + length),
    frame,
  };
}

function decodeResponse(frame, context = {}) {
  const { command, payload } = frame;
  switch (command) {
    case COMMAND.HELLO_RESPONSE:
      return decodeHello(payload);
    case COMMAND.BATTERY_RESPONSE:
      return decodeBattery(payload);
    case COMMAND.CELL_STATUS_RESPONSE:
      return decodeCellStatus(payload);
    case COMMAND.HISTORY_RESPONSE:
      return decodeHistory(payload, context.model);
    case COMMAND.BATTERY_ID_RESPONSE:
      return decodeBatteryId(payload);
    case COMMAND.ENABLE_QI2_RESPONSE:
      return decodeQi2Set(payload);
    case COMMAND.QI2_STATUS_RESPONSE:
      return decodeQi2Status(payload);
    case COMMAND.CELL_TEMP_MODEL_RESPONSE:
      return decodeCellTempModel(payload);
    default:
      return { command, payloadHex: payload.toString("hex").toUpperCase() };
  }
}

function decodeHello(payload) {
  requireLength(payload, 23, "Hello response");
  const modelId = payload.readUInt16LE(0);
  const modelInfo = MODELS.find((item) => item.id === modelId) ?? null;
  const stateCode = payload[22];
  return {
    modelId,
    name: modelInfo?.name ?? "未知型号",
    model: modelInfo?.model ?? null,
    modelInfo,
    serialNumber: cleanAscii(payload.subarray(2, 22)),
    state: {
      code: stateCode,
      description: ["空闲", "充电", "放电"][stateCode] ?? "未知状态",
    },
  };
}

function decodeBattery(payload) {
  requireLength(payload, 18, "Battery response");
  const packedState = payload[6];
  const chargeState = (packedState >> 6) & 0x03;
  const series = (payload[11] >> 4) & 0x0f;
  const parallel = payload[11] & 0x0f;
  return {
    success: payload[0] === 0,
    activated: payload[1] === 1,
    cycleCount: payload.readUInt16LE(2),
    healthPercent: payload.readUInt16LE(4),
    chargeState: {
      code: chargeState,
      description: ["放电", "充电", "空闲"][chargeState] ?? "未知",
    },
    currentFaultCode: packedState & 0x3f,
    errorValue: payload.readUInt16LE(7),
    historyErrorCount: payload.readUInt16LE(9),
    series,
    parallel,
    cellCount: (series || (payload[11] !== 0 ? 1 : 0)) * (parallel || (payload[11] !== 0 ? 1 : 0)),
    levelPercent: payload[12],
    temperatureCelsius: payload.readInt8(13),
    voltageMillivolts: payload.readUInt16LE(14),
    currentMilliamps: payload.readUInt16LE(16),
  };
}

function decodeCellStatus(payload) {
  requireLength(payload, 1, "Cell status response");
  const success = payload[0] === 0;
  const cells = [];
  if (success) {
    for (let offset = 1, index = 1; offset + 4 < payload.length; offset += 5, index += 1) {
      const rawTemperature = payload.readInt8(offset);
      cells.push({
        index,
        temperatureCelsius: rawTemperature === -127 ? null : rawTemperature,
        temperatureAvailable: rawTemperature !== -127,
        voltageMillivolts: payload.readUInt16LE(offset + 1),
        currentMilliamps: payload.readInt16LE(offset + 3),
      });
    }
  }
  return { success, cells };
}

function decodeHistory(payload, model) {
  requireLength(payload, 1, "History response");
  const success = payload[0] === 0;
  const records = [];
  if (!success) return { success, records };

  for (let offset = 1; offset + 7 < payload.length; offset += 8) {
    const timestamp = payload.readUInt32LE(offset);
    const cellId = payload[offset + 4];
    const stateAndFault = payload[offset + 5];
    const chargeState = (stateAndFault >> 6) & 0x03;
    const faultCode = stateAndFault & 0x3f;
    let value = payload.readUInt16LE(offset + 6);
    if ((faultCode === 3 || faultCode === 4) && value > 0x7fff) value -= 0x10000;
    if (model === "WPB1007ZX" && timestamp < 1772323200) continue;
    records.push({
      timestamp,
      time: new Date(timestamp * 1000).toISOString(),
      cellId,
      chargeState: ["放电", "充电", "空闲"][chargeState] ?? "未知",
      faultCode,
      fault: faultDescription(faultCode, cellId, chargeState),
      value,
    });
  }
  return { success, records };
}

function decodeBatteryId(payload) {
  requireLength(payload, 2, "Battery ID response");
  const batteryId = cleanAscii(payload.subarray(2, 31));
  return {
    success: payload[0] === 0,
    cellIndex: payload[1],
    batteryId,
    parsed: parseBatteryId(batteryId),
  };
}

function decodeQi2Set(payload) {
  requireLength(payload, 1, "Qi 2.2 setting response");
  return { success: payload[0] === 0, status: payload[0] };
}

function decodeQi2Status(payload) {
  requireLength(payload, 2, "Qi 2.2 status response");
  return { success: payload[0] === 0, enabled: payload[1] === 1, status: payload[0] };
}

function decodeCellTempModel(payload) {
  requireLength(payload, 5, "Cell temperature/model response");
  return {
    success: payload[0] === 0,
    highTemperatureCelsius: payload.readInt16LE(1),
    lowTemperatureCelsius: payload.readInt16LE(3),
    batteryModel: cleanAscii(payload.subarray(5)),
  };
}

function parseBatteryId(value) {
  const normalized = value?.replace(/\s+/g, "") ?? "";
  if (normalized.length < 9) return null;
  const enterpriseCode = normalized.slice(0, 4);
  const year = ({ F: 2025, G: 2026, H: 2027, J: 2028, K: 2029, L: 2030, M: 2031, N: 2032, P: 2033, R: 2034, S: 2035, T: 2036, V: 2037 })[normalized[6]];
  const month = "123456789ABC".indexOf(normalized[7]) + 1;
  const days = "123456789ABCDEFGHJKLMNPRSTVWXY0";
  const day = days.indexOf(normalized[8]) + 1;
  return {
    enterpriseCode,
    assemblyFactory: ASSEMBLY_FACTORIES[enterpriseCode] ?? "未知组装厂",
    productionDate: year && month && day
      ? `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
      : null,
  };
}

function frameHex(frame) {
  return Buffer.from(frame).toString("hex").toUpperCase().match(/../g)?.join(" ") ?? "";
}

function cleanAscii(buffer) {
  return Array.from(buffer)
    .filter((byte) => byte !== 0 && byte >= 32 && byte <= 126)
    .map((byte) => String.fromCharCode(byte))
    .join("")
    .trim();
}

function faultDescription(code, cellId, chargeState) {
  if (code === 1) return `电池${cellId}过压`;
  if (code === 2) return `电池${cellId}欠压`;
  const state = ["放电", "充电", "空闲"][chargeState] ?? "";
  return ({ 0: "正常", 3: `${state}高温`, 4: `${state}低温`, 5: "过流", 6: "短路", 7: "电芯压差异常" })[code] ?? `未知故障(${code})`;
}

function requireLength(payload, minimum, label) {
  if (payload.length < minimum) {
    throw new Error(`${label} needs at least ${minimum} payload bytes, got ${payload.length}`);
  }
}

function hexByte(value) {
  return value.toString(16).toUpperCase().padStart(2, "0");
}

const XIAOMI_VENDOR_ID = 0x2717;
const DEFAULT_PRODUCT_ID = 0x5118;
const ALTERNATE_VENDOR_ID = 0x1a86;

function listPowerBanks() {
  return NodeHid.devices().filter((device) =>
    [XIAOMI_VENDOR_ID, ALTERNATE_VENDOR_ID].includes(device.vendorId)
    && (device.product?.includes("XiaomiPowerBank") || device.vendorId === XIAOMI_VENDOR_ID),
  );
}

class XiaomiPowerBank extends EventEmitter {
  constructor(deviceInfo, { timeout = 2500, debug = false } = {}) {
    super();
    this.timeout = timeout;
    this.debug = debug;
    this.pending = new Map();
    const openOptions = { nonExclusive: true };
    this.device = deviceInfo.path
      ? new NodeHid.HID(deviceInfo.path, openOptions)
      : new NodeHid.HID(deviceInfo.vendorId, deviceInfo.productId, openOptions);
    this.deviceInfo = {
      ...deviceInfo,
      ...(this.device.getDeviceInfo?.() ?? {}),
    };
    this.device.on("data", (data) => this.#onData(data));
    this.device.on("error", (error) => this.#onError(error));
  }

  async hello() {
    return this.request(buildHello(), COMMAND.HELLO_RESPONSE);
  }

  async batteryInfo() {
    return this.request(buildCommand(COMMAND.GET_BATTERY_INFO), COMMAND.BATTERY_RESPONSE);
  }

  async cellStatus(first, last) {
    return this.request(
      buildCommand(COMMAND.GET_CELL_STATUS, [first, last]),
      COMMAND.CELL_STATUS_RESPONSE,
    );
  }

  async batteryId(index) {
    return this.request(
      buildCommand(COMMAND.GET_BATTERY_ID, [index]),
      COMMAND.BATTERY_ID_RESPONSE,
    );
  }

  async history(first, last) {
    const payload = Buffer.alloc(4);
    payload.writeUInt16LE(first, 0);
    payload.writeUInt16LE(last, 2);
    return this.request(buildCommand(COMMAND.GET_HISTORY, payload), COMMAND.HISTORY_RESPONSE, {
      model: this.model,
    });
  }

  async qi2Status() {
    return this.request(buildCommand(COMMAND.GET_QI2_STATUS), COMMAND.QI2_STATUS_RESPONSE);
  }

  async setQi2(enabled) {
    return this.request(
      buildCommand(COMMAND.ENABLE_QI2, [enabled ? 1 : 0]),
      COMMAND.ENABLE_QI2_RESPONSE,
    );
  }

  async cellTemperatureModel() {
    return this.request(
      buildCommand(COMMAND.GET_CELL_TEMP_MODEL),
      COMMAND.CELL_TEMP_MODEL_RESPONSE,
    );
  }

  request(frame, responseCommand, context = {}) {
    if (this.pending.has(responseCommand)) {
      throw new Error(`响应 0x${hexByte(responseCommand)} 已有等待中的请求`);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(responseCommand);
        reject(new Error(`等待设备响应 0x${hexByte(responseCommand)} 超时`));
      }, this.timeout);
      this.pending.set(responseCommand, { resolve, reject, timer, context });
      try {
        this.write(frame);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(responseCommand);
        reject(error);
      }
    });
  }

  write(frame) {
    if (this.debug) console.error(`[发送] ${frameHex(frame)}`);
    this.device.write([0, ...frame]);
  }

  close({ notifyDevice = false } = {}) {
    if (!this.device) return;
    if (notifyDevice) {
      try {
        this.write(buildCommand(COMMAND.DISCONNECT));
      } catch {
        // 即使设备已拔出，仍继续关闭本地句柄。
      }
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("HID 设备已关闭"));
    }
    this.pending.clear();
    this.device.close();
    this.device = null;
  }

  #onData(data) {
    try {
      if (this.debug) console.error(`[接收] ${frameHex(data)}`);
      const frame = parseFrame(data);
      if (frame.command === COMMAND.ERROR_RESPONSE && this.pending.size > 0) {
        const [expectedCommand, pending] = this.pending.entries().next().value;
        clearTimeout(pending.timer);
        this.pending.delete(expectedCommand);
        pending.reject(new Error(`设备不支持命令（预期响应 0x${hexByte(expectedCommand)}）`));
        return;
      }
      const pending = this.pending.get(frame.command);
      const decoded = decodeResponse(frame, pending?.context);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(frame.command);
        pending.resolve(decoded);
      }
    } catch (error) {
      if (this.debug) console.error(`[协议错误] ${error.message}`);
    }
  }

  #onError(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) return;
  if (args.help) return printHelp();
  if (args.selfTest) return runSelfTest();
  if (args.list) return printDeviceList(listPowerBanks(), args.json);

  if ((args.enableQi2 || args.disableQi2) && !args.yes) {
    return fail("Qi 2.2 是设备配置写入。确认操作时必须同时提供 --yes。", 3);
  }

  let target;
  if (args.vid != null && args.pid != null) {
    // 直接打开可避免设备在第二次 USB 枚举前退出短暂的数据模式。
    target = { vendorId: args.vid, productId: args.pid };
  } else {
    const candidates = listPowerBanks().filter((device) =>
      (args.vid == null || device.vendorId === args.vid)
      && (args.pid == null || device.productId === args.pid),
    );
    if (candidates.length === 0) {
      return fail("没有找到充电宝。请拔插数据线并连续快速按 8 次按键，然后立即重试。", 2);
    }
    if (candidates.length > 1) {
      return fail("找到多个设备，请使用 --vid 和 --pid 指定目标。", 2);
    }
    [target] = candidates;
  }

  let powerBank;
  try {
    powerBank = new XiaomiPowerBank(target, { timeout: args.timeout, debug: args.debug });
  } catch (error) {
    return fail(
      `无法打开充电宝：${error.message}\n`
        + "请确认已快速按键 8 次，并关闭所有正在连接充电宝的浏览器页面。",
      4,
    );
  }

  try {
    const result = await inspectPowerBank(powerBank, args);
    result.connection = { disconnectCommandSent: args.disconnect };
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else printHumanReport(result, args);
  } catch (error) {
    fail(`读取失败：${error.message}`, 1);
  } finally {
    // 默认只释放电脑端句柄，不发送 0x05，让设备继续留在数据模式。
    powerBank.close({ notifyDevice: args.disconnect });
  }
}

async function inspectPowerBank(powerBank, args) {
  const result = {
    usb: publicDeviceInfo(powerBank.deviceInfo),
    device: await powerBank.hello(),
    battery: null,
    cellTemperatureModel: null,
    cells: [],
    batteryIds: [],
    history: [],
    qi2: null,
  };
  powerBank.model = result.device.model;
  result.battery = await powerBank.batteryInfo();

  if (result.battery.cellCount > 0) {
    result.cells = (
      await powerBank.cellStatus(1, result.battery.cellCount)
    ).cells;
    for (let index = 1; index <= result.battery.cellCount; index += 1) {
      result.batteryIds.push(await powerBank.batteryId(index));
    }
  }

  if ((result.device.modelInfo?.id ?? 0) > 14) {
    try {
      result.cellTemperatureModel = await powerBank.cellTemperatureModel();
    } catch (error) {
      if (args.debug) console.error(`[提示] 温度/型号扩展查询失败：${error.message}`);
    }
  }

  if (!args.noHistory && result.battery.historyErrorCount > 0) {
    for (let first = 1; first <= result.battery.historyErrorCount; first += 7) {
      const last = Math.min(first + 6, result.battery.historyErrorCount);
      const page = await powerBank.history(first, last);
      result.history.push(...page.records);
    }
  }

  if (result.device.modelInfo?.supportsQi2 || args.enableQi2 || args.disableQi2) {
    try {
      result.qi2 = await powerBank.qi2Status();
    } catch (error) {
      if (args.debug) console.error(`[提示] Qi 2.2 状态查询失败：${error.message}`);
    }
  }

  if (args.enableQi2 || args.disableQi2) {
    const enabled = args.enableQi2;
    result.qi2Write = { requestedEnabled: enabled, ...(await powerBank.setQi2(enabled)) };
    result.qi2 = await powerBank.qi2Status();
  }
  return result;
}

function printHumanReport(result, options = {}) {
  const { device, battery, cells, batteryIds, history, qi2 } = result;
  const idByCell = new Map(batteryIds.map((item) => [item.cellIndex, item]));
  const validVoltages = cells.map((cell) => cell.voltageMillivolts).filter(Number.isFinite);
  const voltageDifference = validVoltages.length > 1
    ? Math.max(...validVoltages) - Math.min(...validVoltages)
    : null;

  console.log("\n小米充电宝诊断报告");
  console.log("=".repeat(36));
  printField("产品", device.name);
  printField("型号", device.model ?? `未知（编号 ${device.modelId}）`);
  printField("设备序列号", device.serialNumber || "未提供");
  printField("当前状态", device.state.description);
  printField("USB 设备", `${result.usb.vendorIdHex}:${result.usb.productIdHex}`);

  console.log("\n电池概况");
  console.log("-".repeat(36));
  printField("剩余电量", `${battery.levelPercent}%`);
  printField("健康度", `${battery.healthPercent}%`);
  printField("循环次数", `${battery.cycleCount} 次`);
  printField("激活状态", battery.activated ? "已激活" : "未激活");
  printField("充放电状态", battery.chargeState.description);
  printField("电池温度", `${battery.temperatureCelsius}°C`);
  printField("总电压", formatVolts(battery.voltageMillivolts));
  printField("总电流", formatCurrent(battery.currentMilliamps));
  printField("电芯结构", `${battery.series} 串 ${battery.parallel} 并，共 ${battery.cellCount} 节`);
  printField("当前故障", battery.currentFaultCode === 0 ? "无" : `故障代码 ${battery.currentFaultCode}`);
  printField("历史异常", `${battery.historyErrorCount} 条`);

  if (cells.length > 0) {
    console.log("\n分电芯信息");
    console.log("-".repeat(36));
    for (const cell of cells) {
      const batteryId = idByCell.get(cell.index);
      console.log(`电芯 ${cell.index}`);
      printField("  电压", formatVolts(cell.voltageMillivolts));
      printField("  电流", formatCurrent(cell.currentMilliamps));
      printField("  温度", cell.temperatureAvailable ? `${cell.temperatureCelsius}°C` : "无独立测温点");
      if (batteryId?.parsed) {
        printField("  生产厂商", batteryId.parsed.assemblyFactory);
        printField("  生产日期", batteryId.parsed.productionDate ?? "无法解析");
      }
      printField("  电芯编码", batteryId?.batteryId || "未提供");
    }
    if (voltageDifference != null) printField("电芯最大压差", `${voltageDifference} mV`);
  }

  if (device.modelInfo?.supportsQi2) {
    console.log("\n无线充电");
    console.log("-".repeat(36));
    printField("Qi 2.2", qi2?.success ? (qi2.enabled ? "已开启" : "未开启") : "无法读取");
    if (result.qi2Write) printField("本次设置", result.qi2Write.success ? "成功" : "失败");
  }

  console.log("\n异常记录");
  console.log("-".repeat(36));
  if (history.length === 0) console.log("未发现历史异常记录。");
  else {
    for (const record of history) {
      console.log(`${formatDateTime(record.timestamp)}  ${record.fault}  ${formatHistoryValue(record)}`);
    }
  }
  if (options.disconnect) console.log("\n读取完成，已命令充电宝退出数据传输模式。\n");
  else console.log("\n读取完成，未发送退出命令；可直接再次运行。\n");
}

function printDeviceList(devices, json) {
  if (json) return console.log(JSON.stringify(devices.map(publicDeviceInfo), null, 2));
  if (devices.length === 0) {
    console.log("未发现处于数据传输模式的小米充电宝。");
    console.log("请使用数据线连接指定 USB-C 口，并连续快速按键 8 次。");
    return;
  }
  console.log(`发现 ${devices.length} 个候选设备：`);
  devices.forEach((device, index) => {
    console.log(`${index + 1}. ${device.product || "XiaomiPowerBank"}  ${hex16(device.vendorId)}:${hex16(device.productId)}`);
  });
}

function parseArgs(argv) {
  const parsed = {
    timeout: 2500,
    vid: XIAOMI_VENDOR_ID,
    pid: DEFAULT_PRODUCT_ID,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--list") parsed.list = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--debug") parsed.debug = true;
    else if (arg === "--no-history") parsed.noHistory = true;
    else if (arg === "--disconnect") parsed.disconnect = true;
    else if (arg === "--self-test") parsed.selfTest = true;
    else if (arg === "--enable-qi2") parsed.enableQi2 = true;
    else if (arg === "--disable-qi2") parsed.disableQi2 = true;
    else if (arg === "--yes") parsed.yes = true;
    else if (arg === "--vid") {
      const value = parseNumber(argv[++index], "VID");
      if (value == null) return null;
      parsed.vid = value;
    } else if (arg === "--pid") {
      const value = parseNumber(argv[++index], "PID");
      if (value == null) return null;
      parsed.pid = value;
    } else if (arg === "--timeout") {
      const value = parseNumber(argv[++index], "超时时间");
      if (value == null) return null;
      parsed.timeout = value;
    }
    else return fail(`未知参数：${arg}\n使用 --help 查看帮助。`, 2);
  }
  if (parsed.enableQi2 && parsed.disableQi2) {
    return fail("不能同时开启和关闭 Qi 2.2。", 2);
  }
  return parsed;
}

function parseNumber(value, name) {
  if (value == null) return fail(`${name} 缺少数值`, 2);
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return fail(`${name} 数值无效：${value}`, 2);
  return number;
}

function publicDeviceInfo(device) {
  return {
    vendorId: device.vendorId,
    vendorIdHex: hex16(device.vendorId),
    productId: device.productId,
    productIdHex: hex16(device.productId),
    product: device.product,
    manufacturer: device.manufacturer,
    serialNumber: device.serialNumber,
    usagePage: device.usagePage,
    usage: device.usage,
    path: device.path,
  };
}

function printHelp() {
  console.log(`小米充电宝 HID 诊断工具

用途：
  直接通过系统 HID 读取支持型号的产品信息、电量、健康度、循环次数、
  温度、电压、分电芯信息、生产信息、异常历史和 Qi 2.2 状态。
  不依赖 WebUSB、WebHID 或浏览器。

首次安装：
  npm install

最简单的使用方式：
  1. 用支持数据传输的 USB-C 线连接充电宝的指定接口。
  2. 连续快速按充电宝按键 8 次，进入数据传输模式。
  3. 不要先运行设备列表，立即执行：

     npm start

  默认目标为已验证的 VID 0x2717、PID 0x5118，输出中文诊断报告。
  默认只释放电脑端 HID 句柄，不命令充电宝退出数据模式，因此可以直接重复运行。
  充电宝仍可能在长时间无通信后自行退出数据模式。

常用命令：
  npm start                  读取完整信息和异常历史
  npm start -- --no-history  跳过异常历史查询
  npm start -- --json        输出适合程序处理的 JSON
  npm start -- --debug       同时显示中文原始 HID 收发帧
  npm start -- --disconnect  读取后主动让充电宝退出数据模式
  npm run list               只列出候选设备，不发送命令
  npm test                   运行内置协议自检
  npm run help               显示本帮助

选项：
  --json               输出 JSON，而不是中文报告
  --debug              显示原始 HID 收发帧
  --no-history         不读取历史异常记录
  --disconnect         读取后发送 0x05，主动退出数据传输模式
  --list               列出候选 HID 设备
  --vid <数值>         指定厂商 ID，支持十进制或 0x 前缀
  --pid <数值>         指定产品 ID，支持十进制或 0x 前缀
  --timeout <毫秒>     单次响应超时，默认 2500
  -h, --help           显示帮助

设备配置写入（谨慎使用）：
  npm start -- --enable-qi2 --yes
  npm start -- --disable-qi2 --yes

  这两条命令会改变设备配置，缺少 --yes 时工具会拒绝执行。
  已经显示“Qi 2.2 已开启”的设备无需再次设置。

故障排查：
  • “无法打开充电宝”：关闭占用设备的网页，再拔插并快速按键 8 次。
  • “没有找到设备”：检查是否使用数据线和正确的 USB-C 接口。
  • 数据模式持续时间较短，按键 8 次后应直接运行 npm start。
  • 使用 npm start -- --debug 获取详细协议日志。`);
}

function runSelfTest() {
  const command = buildCommand(COMMAND.GET_BATTERY_ID, [2]);
  assert(command.length === 32, "命令帧长度应为 32 字节");
  assert(command[4] === crc8(command.subarray(0, 4)), "命令帧 CRC 错误");

  const hello = buildHello(new Date("2026-01-01T00:00:00Z"));
  assert(hello.subarray(7, 16).toString("ascii") === "xiaomi-pb", "Hello 标识错误");
  assert(hello[16] === crc8(hello.subarray(0, 16)), "Hello CRC 错误");

  const body = Buffer.from([0xa5, 0x17, 0x02, 0x00, 0x01]);
  const response = Buffer.concat([body, Buffer.from([crc8(body)])]);
  const decoded = decodeResponse(parseFrame(response));
  assert(decoded.success && decoded.enabled, "Qi 2.2 状态解析错误");

  const captured = [];
  const originalLog = console.log;
  console.log = (...values) => captured.push(values.join(" "));
  try {
    printHumanReport({
      usb: { vendorIdHex: "0x2717", productIdHex: "0x5118" },
      device: {
        name: "测试充电宝",
        model: "TEST",
        modelId: 0,
        serialNumber: "TEST-SN",
        state: { description: "空闲" },
        modelInfo: { supportsQi2: true },
      },
      battery: {
        levelPercent: 50,
        healthPercent: 100,
        cycleCount: 1,
        activated: true,
        chargeState: { description: "空闲" },
        temperatureCelsius: 25,
        voltageMillivolts: 7500,
        currentMilliamps: 0,
        series: 2,
        parallel: 1,
        cellCount: 2,
        currentFaultCode: 0,
        historyErrorCount: 0,
      },
      cells: [
        { index: 1, voltageMillivolts: 3750, currentMilliamps: 0, temperatureAvailable: true, temperatureCelsius: 25 },
        { index: 2, voltageMillivolts: 3750, currentMilliamps: 0, temperatureAvailable: false, temperatureCelsius: null },
      ],
      batteryIds: [],
      history: [],
      qi2: { success: true, enabled: true },
    });
  } finally {
    console.log = originalLog;
  }
  const report = captured.join("\n");
  assert(report.includes("小米充电宝诊断报告"), "中文报告标题缺失");
  assert(report.includes("无独立测温点"), "无效测温点未转换为可读文本");
  assert(report.includes("Qi 2.2"), "Qi 2.2 中文状态缺失");
  console.log("自检通过：帧长度、CRC、Hello、响应解析和中文报告均正常。");
}

function assert(condition, message) {
  if (!condition) throw new Error(`自检失败：${message}`);
}

function printField(label, value) {
  console.log(`${label.padEnd(10, " ")}：${value}`);
}

function formatVolts(millivolts) {
  return `${(millivolts / 1000).toFixed(3)} V`;
}

function formatCurrent(milliamps) {
  return `${milliamps >= 0 ? "+" : ""}${milliamps} mA`;
}

function formatDateTime(timestamp) {
  // 设备历史时间戳按 UTC+8 的“本地秒数”保存，与原网页保持相同校正。
  return new Date((timestamp - 8 * 60 * 60) * 1000).toLocaleString("zh-CN", {
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
}

function formatHistoryValue(record) {
  if (record.fault.includes("温")) return `${record.value}°C`;
  if (record.fault.includes("压")) return `${(record.value / 1000).toFixed(3)} V`;
  if (record.fault.includes("流")) return `${(record.value / 1000).toFixed(3)} A`;
  return String(record.value);
}

function hex16(value) {
  return `0x${value.toString(16).toUpperCase().padStart(4, "0")}`;
}

function fail(message, code) {
  console.error(message);
  process.exitCode = code;
  return null;
}

await main();
