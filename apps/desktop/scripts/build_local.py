import json
import os
import subprocess

# 本地打包前临时补上 electron 的信息。
#
# monorepo 里 electron 被提升到**仓库根**的 node_modules，apps/desktop 下面
# 没有 —— electron-builder 从这个包目录往上找不到，于是报
#   Cannot compute electron version from installed node modules
# 两条要分清：
#
#   electronVersion  必须给。依赖写的是 `^42.1.0`（不是精确版本），
#                    electron-builder 不会去猜。版本从根 node_modules 里那份
#                    electron/package.json 读，和实际装的对上。
#
#   electronDist     可选，只在 dist 已经存在时才有意义（省一次下载）。
#                    bun install 不会跑 electron 的 postinstall，所以本地
#                    大概率没有 dist —— 那时交给 electron-builder 自己下载。

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
ELECTRON_ROOT = os.path.join(ROOT, "node_modules", "electron")
ELECTRON_DIST = os.path.join(ELECTRON_ROOT, "dist")

with open(os.path.join(ELECTRON_ROOT, "package.json"), encoding="utf-8") as f:
    electron_version = json.load(f)["version"]

with open("package.json", encoding="utf-8") as f:
    data = json.load(f)

original_build = dict(data["build"])

data["build"]["electronVersion"] = electron_version

if os.path.isdir(ELECTRON_DIST):
    data["build"]["electronDist"] = ELECTRON_DIST.replace("\\", "/")
else:
    print("[build_local] 没有本地 electron dist，交给 electron-builder 下载")

def write_package(data):
    # 末尾那个换行要保留：`json.dump` 不写，Git 会把整个文件标成改动
    with open("package.json", "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=4)
        f.write("\n")


write_package(data)

try:
    subprocess.call(["bun", "electron-builder", "--publish=never"])
finally:
    # 一定要恢复：这些字段只对本地打包有效
    data["build"] = original_build
    write_package(data)
