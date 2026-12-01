# 赛事中心 手机端（Android）构建脚本
# 依赖：JDK17（javac/keytool）、Android SDK（build-tools 34 + platforms/android-34）
# 用法：  powershell -File build.ps1 [-Version 0.4.1] [-VersionCode 6]
param(
  [string]$Version = "0.4.1",
  [int]$VersionCode = 6,
  [string]$Sdk = "$PSScriptRoot\..\..\.toolchain\sdk",
  [string]$Jdk = "$PSScriptRoot\..\..\.toolchain\jdk\jdk-17.0.14+7"
)

$ErrorActionPreference = "Stop"
$env:JAVA_HOME = $Jdk
$env:PATH = "$Jdk\bin;$env:PATH"

$bt = "$Sdk\build-tools\34.0.0"
$jar = "$Sdk\platforms\android-34\android.jar"
$src = "$PSScriptRoot\app\src\main"
$out = "$PSScriptRoot\build"
Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$out\classes","$out\dex" | Out-Null

# 1) 资源 + 清单 → 基础 APK（assets 一并打进去）
& "$bt\aapt2.exe" link -o "$out\base.apk" -I $jar --manifest "$src\AndroidManifest.xml" `
  -A "$src\assets" --auto-add-overlay --version-code $VersionCode --version-name $Version
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

# 2) 编译 Java
$javaFiles = Get-ChildItem "$src\java" -Recurse -Filter *.java | ForEach-Object { $_.FullName }
& javac --release 8 -encoding UTF-8 -nowarn -cp $jar -d "$out\classes" $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

# 3) 转 dex
$classFiles = Get-ChildItem "$out\classes" -Recurse -Filter *.class | ForEach-Object { $_.FullName }
& "$bt\d8.bat" --release --min-api 21 --lib $jar --output "$out\dex" $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

# 4) dex 塞回 APK
Push-Location "$out\dex"
# 先合并 dex，再重新对齐（zipalign 必须在签名前）
$zip = "$out\base-dex.apk"
Copy-Item "$out\base.apk" $zip -Force
& "$PSScriptRoot\..\..\pc\node_modules\7zip-bin\win\x64\7za.exe" a -tzip $zip "classes.dex" | Out-Null
Pop-Location
& "$bt\zipalign.exe" -f -p 4 "$out\base-dex.apk" "$out\base-final.apk" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

# 5) 签名（首次自动生成 debug 密钥）
$ks = "$PSScriptRoot\sportshub-debug.keystore"
if (-not (Test-Path $ks)) {
  & keytool -genkeypair -v -keystore $ks -alias sportshub -keyalg RSA -keysize 2048 `
    -validity 10000 -storepass sportshub2024 -keypass sportshub2024 `
    -dname "CN=SportsHub, OU=Dev, O=SportsHub, L=Shanghai, S=Shanghai, C=CN" | Out-Null
}
$apk = "$PSScriptRoot\build\SportsHub-$Version.apk"
& "$bt\apksigner.bat" sign --ks $ks --ks-pass pass:sportshub2024 --key-pass pass:sportshub2024 `
  --out $apk "$out\base-final.apk"
if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }

& "$bt\apksigner.bat" verify -v $apk | Select-Object -First 4
"OUT: $apk  " + [math]::Round((Get-Item $apk).Length / 1MB, 2) + " MB"
