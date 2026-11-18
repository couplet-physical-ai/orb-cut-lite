fn main() {
    // tauri.conf.json bundles ../dist/web (the web app, built by `npm run build`) as
    // Contents/Resources/web. tauri-build refuses a missing resource path, so make sure the folder
    // exists for `cargo test` / `cargo clippy` without a web build (an empty folder serves nothing).
    let _ = std::fs::create_dir_all("../dist/web");
    tauri_build::build()
}
