# 设备资料

旧计量器按 meter、boot、seq 送 16 位累计脉冲，reading 为无符号整数。pulseMl 是每脉冲体积；自然回绕和换 boot 分别记录。旧式监测从同一物理支路读到旅客用水与冲洗合计。split 模式每段返回 {boot,seq,suite,proof,amountMl,from,to}，proof 为当前预约或清洁操作事实。水表只反映测到的量，不替代工作台实际开始或冲洗完成。现用便携控制终端以带 \n 的 JSON 串口行接入，可在同次读取得几行或半行。远侧 split 终端用本地 TCP 并支持重播留存的未确认事实。
plant.heatCurve 给虚拟储热恢复，hotMl 是该时点可用热水，tankMl 是总体余量，两者均受冲洗或实耗影响。预约时间、minimumMl、hotMinimumMl 和可改动窗口供受理。清洁至少满足 cleanMinMl、空置持续及真实清洁回执。样本读数时间可能晚于物理 receiveAt。物理改派或新的预约以模拟门已确认为据。
