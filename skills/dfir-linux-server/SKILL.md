---
name: dfir-linux-server
description: Linux 服务器取证：WSL 只读挂载 raw/E01/LVM/LUKS/BitLocker、journald 与 auth.log、WebShell 与持久化、MySQL、服务仿真；挂载语法与回退见 dfir-wsl-mount。
whenToUse: 检材是 Linux 镜像/分区/网站目录/数据库文件，或题目涉及“服务器被入侵/WebShell/挖矿/日志分析”时。
---

# Linux 服务器取证

## 1. 执行面

```powershell
wsl -d $D -u root -- bash -lc 'command -v ewfmount losetup cryptsetup fls mmls ntfs-3g qemu-img journalctl'
```

- 已确认可用：`ewfmount`、`losetup`、`cryptsetup 2.8.7`（含 bitlk）、`tshark`、
  `python3`、`sqlite3`、`docker`、SleuthKit（`fls/mmls/icat/fsstat/blkls`）、`ntfs-3g`、`qemu-img`。
- 不要用 Windows 侧直接解析 ext4；复杂 LVM/RAID 再考虑 Windows UFS/X-Ways。
- 路径含中文/空格：落 ASCII 脚本再 `bash /mnt/d/.../mnt.sh`，不要把整条命令塞进 `bash -lc "..."`。

## 2. 只读挂载（先做这一步）

详细矩阵、清理和 VMDK/VHDX 转换见 `dfir-wsl-mount`；这里只留最短链：

```bash
# E01
ewfmount "/mnt/z/案件/Server01.E01" /mnt/ewf
LOOP=$(losetup -f --show --read-only --partscan /mnt/ewf/ewf1)
lsblk
mount -o ro,noload /dev/loop0p2 /mnt/case

# raw：二选一
losetup -f --show --read-only --partscan "/mnt/z/案件/disk.raw"
mount -o ro,noload /dev/loop0p2 /mnt/case
mount -o ro,loop "/mnt/z/案件/disk.raw" /mnt/case
```

- **losetup 正确语法**：`losetup -f --show --read-only --partscan <img>`。
  本机 util-linux 2.42.2 上把只读/分区扫描/显示放进旧短选项组合（`-r -P --show`）会报
  `the options --{sizelimit,partscan,read-only,show} are allowed during loop device setup only`。
- 挂载失败先 `file`、`fdisk -l`/`mmls`、`blkid` 判断分区表/文件系统，不要反复 `mount`。
- ext4 用 `-o ro,noload`，避免 journal replay 写盘。

## 3. LVM / LUKS / BitLocker

```bash
# LVM：激活会写元数据；能在副本上做就别在原镜像上做
vgscan
vgchange -ay --readonly <vg>
mount -o ro,noload /dev/<vg>/<lv> /mnt/case

# LUKS（有密码/密钥文件）
cryptsetup open --readonly /dev/loop0p2 case
mount -o ro /dev/mapper/case /mnt/case

# BitLocker（cryptsetup 2.8.7 支持 bitlk；有恢复密钥时）
cryptsetup bitlkDump /dev/loop0p2
cryptsetup bitlkOpen --readonly /dev/loop0p2 bitlk
mount -o ro /dev/mapper/bitlk /mnt/case
```

- `vgscan` 没有 `--readonly`；只读标志加在 `vgchange` 上。
- LVM 起不来：用 `losetup -o <offset> --sizelimit <size>` 直接定位 LV 起点，再 `mount -o ro`。
- 无 BitLocker/LUKS 密钥：记 blocked，走 GES `task bitlocker` 或 Passware（合规授权），不要爆破。
- 加密卷只在镜像副本上开；解密后的 mapper 仍按只读挂载。

## 4. 日志

```bash
# 传统日志
/mnt/case/var/log/auth.log      # Debian/Ubuntu 登录、sudo、ssh
/mnt/case/var/log/secure        # RHEL/CentOS
/mnt/case/var/log/syslog
/mnt/case/var/log/nginx/access.log
/mnt/case/var/log/apache2/access.log

# systemd journal（二进制，必须用 journalctl 离线读）
journalctl --directory=/mnt/case/var/log/journal --no-pager
journalctl --file=/mnt/case/var/log/journal/<machine-id>/system.journal --no-pager
```

- 登录记录：`last -f /mnt/case/var/log/wtmp`、`lastb -f .../btmp`。
- journal 导出：先 `cp -r /mnt/case/var/log/journal/<machine-id>/* artifacts/journal/`，
  再 `journalctl --file=... > artifacts/journal/all.txt`；给 unit + 行号。
- 时间线：把 auth.log、nginx、journal、`~/.bash_history` 写进 `dfir_note(kind="timeline")`。

## 5. 用户与持久化

- `/etc/passwd`、`/etc/shadow`（UID=0 的非 root 账号）
- `/etc/sudoers`、`/etc/sudoers.d/`
- `~/.ssh/authorized_keys`、`~/.ssh/known_hosts`
- 每用户 `crontab -l`、`/etc/cron*`、`/var/spool/cron`
- `systemd`：`/etc/systemd/system/*.service`、`/etc/rc.local`、`/etc/init.d`
- `ld.so.preload`（rootkit 常用）、`/etc/ld.so.conf.d/`
- 隐藏文件：`.config`、`.` 开头的可执行文件、`/dev/shm`、`/tmp`
- 容器：`/var/lib/docker/`、`/var/lib/containerd/`；overlay 会掩盖宿主文件，必要时看快照层。

## 6. WebShell 与网站

```bash
grep -rIl -E "eval\(|assert\(|base64_decode|shell_exec|system\(|passthru\(|preg_replace.*/e" /mnt/case/var/www
find /mnt/case/var/www -type f -newermt "2026-05-01" -ls
```

- 上传目录（`uploadfile`、`uploads`）按时间排序；WebShell 常伪装成图片/缓存文件。
- 结合 nginx access.log 找 POST 到可疑文件的请求；请求体可用 PCAP/日志还原。
- 一句话木马密钥可能在 URL 参数（如 `?ver=<hex>`），配合流量解密。

## 7. MySQL / 数据库

- 数据目录：`/var/lib/mysql/<db>/`（`.ibd`、`.frm`、`db.opt`）。
- MySQL 8 可用 `ibd2sdi` 从 `.ibd` 提取表结构；`frm` 是旧版结构。
- 最稳：整目录复制到 `artifacts/`，用同版本 MySQL 容器挂载只读副本再查询。
- `binlog`（`mysql-bin.*`）能还原增删改；`mysqlbinlog` 解析；不要在原件上启 MySQL。
- SQLCipher/加密库见 `dfir-database-app`。

## 8. 服务仿真（可选）

只读挂载不足以验证“服务行为”时：

```bash
docker run --rm -it -v /mnt/case/var/www:/app:ro -p 8080:80 php:7.4-apache
```

或 `chroot /mnt/case /bin/bash`（先确认架构一致）。仿真是**只读 + 临时层**，
不向 `/mnt/case` 写；需要写入时复制到 `artifacts/rootfs` 再起容器。
完整 VM/网络 preflight 见 `dfir-emulation-boot`。

## 9. 常见坑

- `journalctl` 必须指到 journal 目录/文件；直接 `cat system.journal` 是二进制。
- 挂载后忘记 `umount` 会占住 loop 设备；`losetup -a` 查残留。
- 镜像里 `/etc/mtab` 指向 `/proc/mounts`，取证分析不要依赖它。
- 挖矿/木马常改 `crontab`/`systemd`，也可能只在内存；磁盘没找到不等于没发生。
- 时区：Linux 日志常为 UTC 或本地时区；用 `/etc/timezone`、`/etc/localtime` 确认。
- LVM 激活、`e2fsck`、`ntfsfix` 都会写盘；只读是硬约束，能在副本上做就别碰原件。
