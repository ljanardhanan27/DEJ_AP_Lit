from playwright.sync_api import sync_playwright

API_BASE = "http://localhost:8000"
FRONTEND = "http://localhost:8080"

def run():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False, slow_mo=500)
        context = browser.new_context(viewport={"width": 1200, "height": 800})
        page = context.new_page()

        # --- Landing page ---
        page.goto(f"{FRONTEND}/index.html")
        page.wait_for_timeout(1000)
        page.screenshot(path="screenshot_01_landing.png", full_page=True)

        # --- Register teacher ---
        page.fill('input#regUsername', "apteacher")
        page.fill('input#regPassword', "password123")
        page.click('button:has-text("Create Account")')
        page.wait_for_timeout(1000)

        # --- Login ---
        page.fill('input#loginUsername', "apteacher")
        page.fill('input#loginPassword', "password123")
        page.click('button:has-text("Log In")')
        page.wait_for_timeout(2000)
        page.screenshot(path="screenshot_02_teacher_login.png", full_page=True)

        # Wait for dashboard to load
        page.wait_for_selector(".tab-panel.active", timeout=10000)

        # --- Create a class ---
        page.click('button[data-tab="classes"]') if page.locator('button[data-tab="classes"]').count() > 0 else None
        # Actually classes are on dashboard tab by default
        # Click texts tab
        page.click('button[data-tab="texts"]')
        page.wait_for_timeout(1000)

        # Upload a text
        page.fill('input#textTitle', "The Great Gatsby - Excerpt")
        page.fill('input#textAuthor', "F. Scott Fitzgerald")
        page.fill('textarea#textContent', "In my younger and more vulnerable years my father gave me some advice that I've been turning over in my mind ever since. 'Whenever you feel like criticizing any one,' he told me, 'just remember that all the people in this world haven't had the advantages that you've had.'\n\nHe didn't say any more, but we've always been unusually communicative in a reserved way, and I understood that he meant a great deal more than that. In consequence, I'm inclined to reserve all judgments, a habit that has opened up many curious natures to me and also made me the victim of not a few veteran bores.")
        page.click('button:has-text("Upload Text")')
        page.wait_for_timeout(2000)
        page.screenshot(path="screenshot_03_text_upload.png", full_page=True)

        # --- Create assignment ---
        page.click('button[data-tab="assignments"]')
        page.wait_for_timeout(1000)
        page.fill('input#assignTitle', "Gatsby Opening Passage DEJ")
        page.click('button:has-text("Do a Call — Generate Socratic Questions")')
        page.wait_for_timeout(5000)  # AI call takes time
        page.screenshot(path="screenshot_04_ai_questions.png", full_page=True)

        page.click('button:has-text("Create Assignment")')
        page.wait_for_timeout(1000)
        page.screenshot(path="screenshot_05_assignment_created.png", full_page=True)

        # --- View assignments ---
        page.wait_for_timeout(1000)
        page.screenshot(path="screenshot_06_assignments_list.png", full_page=True)

        # --- Student flow: join class ---
        # Open new tab for student
        page2 = context.new_page()
        page2.goto(f"{FRONTEND}/index.html")
        page2.wait_for_timeout(1000)

        # Student joins with class code - need to get class code from teacher dashboard
        # Go back to classes tab to see code
        page.bring_to_front()
        page.click('button[data-tab="dashboard"]')
        page.wait_for_timeout(1000)
        page.screenshot(path="screenshot_07_dashboard_classes.png", full_page=True)

        browser.close()

if __name__ == "__main__":
    run()