/**
 * 在线状态：lobby / queue / room / battle
 * 只保存在 Node 内存中，离线即消失；持久化数据仍由 Python 负责。
 */
export class Presence {
  constructor() {
    this.map = new Map();
  }

  set(userId, status) {
    this.map.set(userId, status);
    return status;
  }

  get(userId) {
    return this.map.get(userId) || "offline";
  }

  remove(userId) {
    this.map.delete(userId);
  }
}
