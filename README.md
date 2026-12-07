# 双板电纸展签刷新与线下领件

本地模拟板卡，Node.js 22+（无第三方依赖）。运行 npm test 检查板卡、来件及既有读取端。

应用层（刷新策略、校准电源分配、实领件、换标尺与换签翻转的可复查流程）见 [APP.md](APP.md)，
端到端台架程序为 `npm run bench`（工作目录可选，保留全部板盘与台账）。

运行 node panel.mjs left 0 盘路径 或 right。TCP 一行 JSON，read 返回真实像素、历史、启动号、时钟和 BUSY。dma 需当前 boot、row(0–7)、12字节行的十六进制 bytes，硬件占2ms。pulse 带 boot、phase（erase、draw、trim）、wave，实际采用缓冲并分别占700/280/130ms；tick 带 boot 与本机 to。重启保留已经着色的96个字节、残影及历史，丢缓冲和本地时钟，从新boot开始。stage 是尚未采用的缓冲。right 的线顺序相反。灯下的 photos.json 为独立读者坐标光学样本。

 node pickup.mjs front 0 独立盘 或 case，HTTP GET/POST /ledger，写入 label、image、lot、kind。camera 记录独立照片印记，taken 需此前 camera，returned 需已经实领。在当前端还未返还时不能覆盖其现场牌。设备只记录光学/保管事实，不保证图正确。文件 power-and-wave.json 给同一窗口的可证能量及实测波形、累计余色边界；photos.json 给旧图、初次全刷分支和后继局部图的位置及状态。像素值为0–255灰度，区间半开，实际影像按每点保守误差。

power-jig.mjs 模拟独立接触电源，TCP 一行JSON：read，attach 带 boot/at/chip/lead/witness=contact-closed，sample 带 mv/ma 与当前同一接头，detach 带 witness=contact-open；重开保存实体接头和原样记录但本地钟重启。panel.mjs 的 pulse 还支持 cut_after（实际着色的原生像素数），不是回执或计划数。运行 node optical-read.mjs right 0 独立日志 板盘 读 /scan?label=展签&first=4&last=6，返回头0x4a91、板boot/端侧/首末行各u8，余色u16、当地时钟u32，随行原物理像素和CRC32小端。独立读头记录每次实际收到的CRC，不负责当前板身份、原始新图或合法领用；上述现场分段的时间、温区与图源在 partial-pulse-evidence.json。这台旧 optical-read 读的是线性 display 的读者方向；右板写盘时已变换列。旧读头的查询 label 是日志标签，只有另外实际贴码或实体保管来件能确定身份。sticker-optic 新读头的像素由物理方向按 electrode-layout.json 转换。

wave-board.mjs 是有公共电极的独立4灰级替身（node wave-board.mjs R-301 0 盘）。TCP行体含 boot、clock（同代本机钟）；read，attach-sticker 要实际 label 和 contact-tag；apply-lut 带 revision 和 read-back-crc；temperature-reset 给 electrode 及诊断得到的 capacity；pulse-row 带 row、12位 drive（0负1浮2正）、temp、可选 cut_after。设备只按物理规则变电荷并保留贴码及实际结果；复位清临时帧。独立光学 node sticker-optic.mjs 0 板盘 光学日志，GET /measure?from=4&to=6，头0xf891大端、boot/lut/首末行/实体码长度/贴码长度各u8、朝向u16、当地时钟u24，然后真实实体码、贴码、像素强度字节、CRC32大端。electrode-layout.json 和两份两位灰阶文件是实际硬件标尺与新旧目标图。旧端 node legacy-view.mjs fixtures/legacy-ranges.bin 1 可实际读取历史局部灰阶。

node temp-lut.mjs R-301 0 当地盘 启动独立波形存储。read 查双槽原字节和采用，page 带 boot/at/slot/16字节页头 address/hex，可 cut_after 只写部分。adopt 本机只认 64 字节格式、提交字节与CRC，留采用历史；程序另负责验证实际板型、连接和可用范围。格式 LUT1，版本u8、类别u8、器件u16、温带及电极字节8、40字节有符号电压步、CRC32 LE在56、实际提交标记0xa5在63。lut-service.json 给真实断页、旧图仍实见和新标签独立采用前后的现场来件。

wave-board.mjs 第四参数可传 temp-lut 独立存储盘以启用真实读入；direction 需要 anchor-contact，sensor-pad 给当前实际 multipliers 位掩码和 current-pad。带存储盘时 apply-lut 另给实读 crc，且与盘位置、板身、传感插针匹配；记录的 signed steps 在物理 pulse-row 中按实际温带和电极反馈产生不同电荷。LUT3 实测光学中心为24/83/169/230，旧端中心22/86/164/232。fixtures/photos.json 的两条 base 原件与完全展出均具有独立像素和接件身份；legacy-view.mjs 可读 1/front 或2/case。

B-336 与上一张 B-301 使用不同的真实目标片。lut-service.json 的 B-336-current-scope 给变位后两行原物电荷、独立读取的各电极余量、暖档及六字节两位灰阶目标 B-336-target.raw，物理行与读者方向此时一致。
