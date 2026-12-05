use tauri::{
    menu::{MenuEvent, MenuItem, HELP_SUBMENU_ID},
    AppHandle,
};
use tauri_plugin_opener::OpenerExt;

const SUPPORT_MENU_ID: &str = "scratchtree-support";
const SUPPORT_URL: &str = "https://scratchtree.barbajoe.tech/support/";

pub(crate) fn setup(app: &AppHandle) -> tauri::Result<()> {
    if let Some(menu) = app.menu() {
        if let Some(help) = menu
            .get(HELP_SUBMENU_ID)
            .and_then(|item| item.as_submenu().cloned())
        {
            let item = MenuItem::with_id(
                app,
                SUPPORT_MENU_ID,
                "Scratchtree Support",
                true,
                None::<&str>,
            )?;
            help.append(&item)?;
        } else {
            eprintln!("Scratchtree could not find the Help menu.");
        }
    } else {
        eprintln!("Scratchtree could not find the application menu.");
    }
    Ok(())
}

pub(crate) fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    if event.id() == SUPPORT_MENU_ID {
        if let Err(error) = app.opener().open_url(SUPPORT_URL, None::<&str>) {
            eprintln!("Scratchtree could not open support: {error}");
        }
    }
}
